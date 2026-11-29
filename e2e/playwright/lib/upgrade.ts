// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

// Helpers for the upgrade run (E2E_UPGRADE_FROM, see the README's "Upgrade tests"). The seed,
// apply and verify projects run in separate worker processes, so they hand data over through a
// state file in results/upgrade/.

import {execFileSync} from 'child_process';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import type {Client4} from '@mattermost/client';
import {expect} from '@playwright/test';

import {DrivePluginSettings, PLUGIN_ID, uploadPlugin} from './drive_plugin';
import {preservedServiceSettings, serverMode} from './server_mode';

const REPO = 'mattermost/mattermost-plugin-google-drive';
const E2E_DIR = path.resolve(__dirname, '..');
const UPGRADE_DIR = path.join(E2E_DIR, 'results', 'upgrade');
const STATE_FILE = path.join(UPGRADE_DIR, 'upgrade-state.json');

/** Non-default plugin settings the seed sets on the base release, so verify can tell they carried over. */
export const UPGRADE_SETTINGS = {queriesPerMinute: 6000, burstSize: 150};

export type PluginManifest = {id: string; version: string; min_server_version?: string};

export type BaseRelease = {tag: string; bundlePath: string; manifest: PluginManifest};

/** What the seed created on the base release. */
export type UpgradeState = {
    baseTag: string;
    baseVersion: string;
    teamName: string;
    botUserId: string;
    /** The Google Drive bot's DM channel with the owner, where its welcome and activity DMs go. */
    ownerBotChannelId: string;
    owner: {id: string; username: string};
    collab: {id: string; username: string};
    /** SHA-256 of the EncryptionKey the base release generated, read unmasked through mmctl (compose only). */
    encryptionKeyHash?: string;
    /** The owner's Drive watch channel as the base release stored it. */
    watchChannelId: string;
    /** An owner's Google Doc the collaborator commented on, with the comment the base release posted. */
    commentedFile: {id: string; name: string; commentText: string};
    /** The Google consent URL of a connection the collaborator started on the base release and never finished. */
    pendingConsentUrl: string;
};

export function upgradeFrom(): string | undefined {
    return process.env.E2E_UPGRADE_FROM?.trim() || undefined;
}

type Semver = {major: number; minor: number; patch: number; prerelease: string[]};

/** Parses `[v]X.Y.Z[-pre][+build]`; build metadata is dropped, as semver precedence ignores it. */
export function parseVersion(version: string): Semver {
    const match = version.trim().match(/^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/);
    if (!match) {
        throw new Error(`"${version}" is not a semantic version`);
    }
    return {major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] ? match[4].split('.') : []};
}

/** Orders by semver precedence: 2.0.0-rc1 < 2.0.0 = 2.0.0+abc123 < 2.0.1. */
export function compareVersions(a: string, b: string): number {
    const [x, y] = [parseVersion(a), parseVersion(b)];
    for (const key of ['major', 'minor', 'patch'] as const) {
        if (x[key] !== y[key]) {
            return Math.sign(x[key] - y[key]);
        }
    }
    if (!x.prerelease.length || !y.prerelease.length) {
        return Math.sign(y.prerelease.length - x.prerelease.length);
    }
    for (let i = 0; i < Math.max(x.prerelease.length, y.prerelease.length); i++) {
        const [p, q] = [x.prerelease[i], y.prerelease[i]];
        if (p === undefined || q === undefined) {
            return p === undefined ? -1 : 1;
        }
        const [pn, qn] = [/^\d+$/.test(p), /^\d+$/.test(q)];
        if (pn && qn && Number(p) !== Number(q)) {
            return Math.sign(Number(p) - Number(q));
        }
        if (pn !== qn) {
            return pn ? -1 : 1;
        }
        if (p !== q) {
            return p < q ? -1 : 1;
        }
    }
    return 0;
}

/** Reads plugin.json from a bundle. Release bundles prefix their entries with "./", make dist does not. */
export function bundleManifest(bundlePath: string): PluginManifest {
    const entries = execFileSync('tar', ['-tzf', bundlePath], {encoding: 'utf8'}).split('\n');
    const entry = entries.map((e) => e.trim()).find((name) => /^(\.\/)?[^/]+\/plugin\.json$/.test(name));
    if (!entry) {
        throw new Error(`No plugin.json in ${bundlePath}`);
    }
    return JSON.parse(execFileSync('tar', ['-xzOf', bundlePath, entry], {encoding: 'utf8'}));
}

function githubToken(): string {
    const token = process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
    if (token) {
        return token;
    }
    try {
        return execFileSync('gh', ['auth', 'token'], {encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore']}).trim();
    } catch {
        // The repository is public: unauthenticated requests work, with a lower rate limit.
        return '';
    }
}

type GithubAsset = {name: string; browser_download_url: string};
type GithubRelease = {tag_name: string; draft: boolean; prerelease: boolean; assets: GithubAsset[]};

async function githubGet<T>(apiPath: string, token: string): Promise<T> {
    const response = await fetch(`https://api.github.com${apiPath}`, {
        headers: {Accept: 'application/vnd.github+json', ...(token ? {Authorization: `Bearer ${token}`} : {})},
    });
    if (!response.ok) {
        throw new Error(`GitHub GET ${apiPath} failed (${response.status}): ${await response.text()}`);
    }
    return response.json() as Promise<T>;
}

async function listReleases(token: string): Promise<GithubRelease[]> {
    const releases: GithubRelease[] = [];
    for (let page = 1; page <= 10; page++) {
        const batch = await githubGet<GithubRelease[]>(`/repos/${REPO}/releases?per_page=100&page=${page}`, token);
        releases.push(...batch);
        if (batch.length < 100) {
            break;
        }
    }
    return releases;
}

/**
 * Customers upgrade along one major line (a new major can raise min_server_version), so `latest`
 * is the newest published, non-prerelease release with the build's major that is not newer than
 * the build. Not GitHub's "Latest" flag, which can point at another major. An explicit tag must
 * meet the same rules (prereleases allowed).
 */
async function resolveRelease(spec: string, buildVersion: string, token: string): Promise<GithubRelease> {
    const build = parseVersion(buildVersion);
    const fits = (tag: string) => {
        try {
            return parseVersion(tag).major === build.major && compareVersions(tag, buildVersion) <= 0;
        } catch {
            return false;
        }
    };

    if (spec === 'latest') {
        const candidates = (await listReleases(token))
            .filter((r) => !r.draft && !r.prerelease && fits(r.tag_name) && parseVersion(r.tag_name).prerelease.length === 0)
            .sort((a, b) => compareVersions(b.tag_name, a.tag_name));
        if (candidates.length === 0) {
            throw new Error(
                `No published ${build.major}.x release at or below build ${buildVersion}. Set E2E_UPGRADE_FROM to a release tag, e.g. E2E_UPGRADE_FROM=v2.0.0.`,
            );
        }
        return candidates[0];
    }

    const tag = spec.startsWith('v') ? spec : `v${spec}`;
    parseVersion(tag);
    if (!fits(tag)) {
        throw new Error(`E2E_UPGRADE_FROM=${spec} must be a ${build.major}.x release at or below build ${buildVersion}.`);
    }
    return githubGet<GithubRelease>(`/repos/${REPO}/releases/tags/${tag}`, token);
}

/** The test server runs linux/amd64; releases also ship darwin, windows, arm64, a universal bundle and signatures. */
function pickAsset(release: GithubRelease): GithubAsset {
    const asset =
        release.assets.find((a) => a.name.endsWith('-linux-amd64.tar.gz')) ??
        release.assets.find((a) => a.name === `mattermost-plugin-google-drive-${release.tag_name}.tar.gz`);
    if (!asset) {
        throw new Error(`Release ${release.tag_name} has no linux-amd64 or universal plugin bundle`);
    }
    return asset;
}

/** Downloads into the ignored results/upgrade/, reusing an earlier download. */
async function download(asset: GithubAsset): Promise<string> {
    const target = path.join(UPGRADE_DIR, asset.name);
    if (fs.existsSync(target) && fs.statSync(target).size > 0) {
        return target;
    }
    const response = await fetch(asset.browser_download_url);
    if (!response.ok) {
        throw new Error(`Downloading ${asset.name} failed (${response.status})`);
    }
    fs.mkdirSync(UPGRADE_DIR, {recursive: true});
    fs.writeFileSync(target, Buffer.from(await response.arrayBuffer()));
    return target;
}

function coerceServerVersion(version: string): number[] {
    return (version.match(/\d+/g) ?? []).slice(0, 3).map(Number);
}

/**
 * Resolves E2E_UPGRADE_FROM against the build under test, downloads that release's bundle and
 * checks it can run on the test server (fails instead of picking another release).
 */
export async function fetchBaseRelease(adminClient: Client4, spec: string, buildVersion: string): Promise<BaseRelease> {
    const release = await resolveRelease(spec, buildVersion, githubToken());
    const bundlePath = await download(pickAsset(release));
    const manifest = bundleManifest(bundlePath);
    if (manifest.id !== PLUGIN_ID) {
        throw new Error(`${bundlePath} is plugin ${manifest.id}, not ${PLUGIN_ID}`);
    }

    const server = coerceServerVersion((await adminClient.getClientConfig()).Version ?? '');
    const min = coerceServerVersion(manifest.min_server_version ?? '0.0.0');
    const older = min.findIndex((part, i) => part !== (server[i] ?? 0));
    if (older !== -1 && (server[older] ?? 0) < min[older]) {
        throw new Error(
            `${release.tag_name} needs Mattermost ${manifest.min_server_version}, but the test server runs ${server.join('.')}. ` +
                'Pin E2E_UPGRADE_FROM to a release that supports it, or set MM_IMAGE to a newer server.',
        );
    }
    return {tag: release.tag_name, bundlePath, manifest};
}

export async function runningPluginVersion(adminClient: Client4): Promise<string | undefined> {
    const statuses = await adminClient.getPluginStatuses();
    return statuses.find((s) => s.plugin_id === PLUGIN_ID && s.state === 2)?.version;
}

/**
 * Configures the plugin the way an admin sets up a new install, before the base release is
 * enabled: the OAuth client, and non-default rate limits so verify can tell they carried over.
 * EncryptionKey is left empty, so the base release generates it on activation
 * (config.SetDefaults), as it does for a customer.
 */
export async function configureBaseRelease(adminClient: Client4, oauth: DrivePluginSettings) {
    // A plugin left enabled by an earlier run would activate the base release with that run's key.
    await adminClient.disablePlugin(PLUGIN_ID).catch(() => undefined);
    await adminClient.patchConfig({
        ServiceSettings: {
            ...preservedServiceSettings(),
            SiteURL: process.env.PW_BASE_URL,
            AllowedUntrustedInternalConnections: 'localhost 127.0.0.1',
        },
        PluginSettings: {
            Plugins: {
                [PLUGIN_ID]: {
                    googleoauthclientid: oauth.googleOAuthClientId,
                    googleoauthclientsecret: oauth.googleOAuthClientSecret,
                    encryptionkey: '',
                    queriesperminute: UPGRADE_SETTINGS.queriesPerMinute,
                    burstsize: UPGRADE_SETTINGS.burstSize,
                },
            },
        },
    } as any);
}

/**
 * Uploads a bundle over whatever version is installed (as an admin upgrading in the System
 * Console), enables it and waits until that version is the one running. Leaves the plugin
 * settings alone.
 */
export async function installPluginBundle(adminClient: Client4, bundlePath: string, expectedVersion: string) {
    await uploadPlugin(adminClient, bundlePath);
    await adminClient.enablePlugin(PLUGIN_ID);
    await expect
        .poll(() => runningPluginVersion(adminClient), {message: `plugin ${PLUGIN_ID} ${expectedVersion} should be running`, timeout: 60_000})
        .toBe(expectedVersion);
}

function compose(args: string[]): string {
    return execFileSync('docker', ['compose', '--profile', 'fake', ...args], {
        cwd: E2E_DIR,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
    });
}

/**
 * The plugin's settings as stored, with secrets unmasked (the REST API masks them), read through
 * mmctl in local mode inside the compose stack's Mattermost container. Undefined on an external
 * server. The compose project comes from COMPOSE_PROJECT_NAME when set.
 */
export function storedPluginSettings(): Record<string, unknown> | undefined {
    if (serverMode() !== 'compose') {
        return undefined;
    }
    const out = compose(['exec', '-T', 'mattermost', '/mattermost/bin/mmctl', '--local', '--json', 'config', 'get', 'PluginSettings.Plugins']);
    return (JSON.parse(out) as Record<string, Record<string, unknown>>)[PLUGIN_ID];
}

/**
 * Error-level server log lines about the plugin since `since` (an ISO time): its own errors (e.g.
 * a token that does not decrypt) and the server's about it (e.g. a failed activation). Read from
 * the compose stack's container logs (JSON lines), so empty on an external server.
 */
export function pluginErrorsSince(since: string): string[] {
    if (serverMode() !== 'compose') {
        console.warn('Skipping the server log check: it reads the docker compose logs of the disposable server.');
        return [];
    }
    const logs = compose(['logs', '--no-color', '--no-log-prefix', '--since', since, 'mattermost']);
    return logs.split('\n').filter((line) => {
        if (!line.startsWith('{') || !line.includes(PLUGIN_ID)) {
            return false;
        }
        try {
            const entry = JSON.parse(line) as {level?: string; plugin_id?: string};
            return entry.plugin_id === PLUGIN_ID && ['error', 'critical', 'fatal'].includes(entry.level ?? '');
        } catch {
            return false;
        }
    });
}

/** Identifies an encryption key in the state file without writing the key itself. */
export function keyHash(key: string): string {
    return crypto.createHash('sha256').update(key).digest('hex');
}

export function writeUpgradeState(state: UpgradeState) {
    fs.mkdirSync(UPGRADE_DIR, {recursive: true});
    fs.writeFileSync(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

export function readUpgradeState(): UpgradeState {
    if (!fs.existsSync(STATE_FILE)) {
        throw new Error(`${STATE_FILE} is missing. The upgrade-seed project writes it, so run with E2E_UPGRADE_FROM set.`);
    }
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
}

export function readUpgradeStateIfAny(): UpgradeState | undefined {
    return fs.existsSync(STATE_FILE) ? readUpgradeState() : undefined;
}

export function removeUpgradeState() {
    fs.rmSync(STATE_FILE, {force: true});
}
