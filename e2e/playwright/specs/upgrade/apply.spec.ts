// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {findPluginBundle} from '../../lib/drive_plugin';
import {expect, test} from '../../lib/test';
import {
    bundleManifest,
    compareVersions,
    installPluginBundle,
    parseVersion,
    pluginErrorsSince,
    readUpgradeState,
    runningPluginVersion,
} from '../../lib/upgrade';

/**
 * @objective Upgrade the plugin from the base release to the build under test, keeping the settings the base release had
 *
 * @precondition
 * The upgrade-seed project installed the base release and seeded data through it
 */
test('upgrades the base release to the local build', {tag: '@upgrade'}, async ({pw}) => {
    const state = readUpgradeState();
    const {adminClient} = await pw.getAdminClient();
    const bundle = findPluginBundle();
    const buildVersion = bundleManifest(bundle).version;

    // Margin for clock skew between the host and the server container.
    const since = new Date(Date.now() - 5_000).toISOString();

    // # Upload the local build over the base release, without touching the plugin settings
    await installPluginBundle(adminClient, bundle, buildVersion);

    // * Verify the local build is the one running
    const running = await runningPluginVersion(adminClient);
    expect(running).toBe(buildVersion);

    // * Verify it has the base release's major version and is not older
    expect(parseVersion(running!).major).toBe(parseVersion(state.baseVersion).major);
    const order = compareVersions(running!, state.baseVersion);
    expect(order).toBeGreaterThanOrEqual(0);

    // A build past a newer tag is a version upgrade (strict). A master or PR build reports the last
    // tag's version with a +hash, so it equals the base (relaxed): the code still differs.
    const regime = order > 0 ? 'strict' : 'relaxed';
    test.info().annotations.push({type: 'upgrade', description: `${regime}: ${state.baseVersion} → ${running}`});

    // * Verify the server logged no plugin errors during the upgrade
    expect(pluginErrorsSince(since)).toEqual([]);
});
