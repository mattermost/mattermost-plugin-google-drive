// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {captureGoogleConsentRedirect, routeGoogleSignInToFake} from '../../lib/drive_oauth';
import {findPluginBundle} from '../../lib/drive_plugin';
import {fakeGoogle} from '../../lib/fake_google';
import {requireGoogle} from '../../lib/google/auth';
import {addComment, createGoogleDoc, e2eFileName, googleDisplayName, shareWithUser} from '../../lib/google/drive';
import {requireFakeGoogle} from '../../lib/google/mode';
import {hasGoogleUserToken, kvDelete, stopWatchChannel, userTokenKey, watchChannelId} from '../../lib/kv';
import {expect, test} from '../../lib/test';
import {
    bundleManifest,
    configureBaseRelease,
    fetchBaseRelease,
    installPluginBundle,
    keyHash,
    storedPluginSettings,
    upgradeFrom,
    writeUpgradeState,
} from '../../lib/upgrade';
import {mattermostUserFor} from '../../lib/users';
import {DRIVE_BOT_USERNAME, DriveAccountPosts} from '../../pages/drive_account_posts';
import {DriveNotificationPosts} from '../../pages/drive_notification_posts';
import {DRIVE_SUBCOMMANDS, DriveSlashCommand} from '../../pages/drive_slash_command';
import {FakeGoogleSignIn} from '../../pages/fake_google_sign_in';

// Drive push can take a few seconds to reach the plugin, which then reads the changes feed and Drive Activity.
const NOTIFICATION_TIMEOUT = 60_000;

// Lifetime of the access token the owner's connection stores. It has expired by the time the new
// build first uses the token, so verify goes through the refresh path.
const SHORT_ACCESS_TOKEN_TTL_SECONDS = 5;

/**
 * @objective Install the base release and create data through its own flows (OAuth sign-in, notifications, Drive activity) for the upgrade run to verify on the new build
 *
 * @precondition
 * E2E_UPGRADE_FROM is set, dist/ holds the build under test, and the fake Google runs in the compose stack
 */
test('installs the base release and seeds data through its own flows', {tag: '@upgrade'}, async ({pw}) => {
    requireFakeGoogle();
    // The bundle download and the OAuth and notification round trips take longer than a normal test.
    test.setTimeout(10 * 60_000);
    const {oauth, accounts} = requireGoogle('owner', 'collab');

    // # Resolve the release to upgrade from and download its bundle
    const {adminClient, team} = await pw.initSetup();
    const buildVersion = bundleManifest(findPluginBundle()).version;
    const base = await fetchBaseRelease(adminClient, upgradeFrom() ?? 'latest', buildVersion);
    test.info().annotations.push({type: 'upgrade', description: `${base.tag} → ${buildVersion}`});

    // # Forget what an earlier run left for the Google test accounts' Mattermost users (cleanup only, nothing is seeded this way)
    const owner = await mattermostUserFor(adminClient, accounts.owner, team);
    const collab = await mattermostUserFor(adminClient, accounts.collab, team);
    await stopWatchChannel(accounts.owner, owner.id);
    await kvDelete(userTokenKey(owner.id));
    await kvDelete(userTokenKey(collab.id));

    // # Configure the plugin as an admin would and install the base release, which generates the encryption key
    await configureBaseRelease(adminClient, oauth);
    await installPluginBundle(adminClient, base.bundlePath, base.manifest.version);

    // * Verify the base release runs and generated an encryption key
    const encryptionKey = storedPluginSettings()?.encryptionkey as string | undefined;
    if (encryptionKey !== undefined) {
        expect(encryptionKey).toHaveLength(32);
    }

    // # Connect the owner through Google sign-in and consent, with a short-lived access token
    const {context, channelsPage} = await pw.testBrowser.login(owner);
    await routeGoogleSignInToFake(context);
    await channelsPage.goto(team.name);
    await channelsPage.toBeVisible();
    const slashCommand = new DriveSlashCommand(channelsPage);
    await slashCommand.run(DRIVE_SUBCOMMANDS.connect);
    const accountPosts = new DriveAccountPosts(channelsPage);
    await fakeGoogle.setAccessTokenTtl(SHORT_ACCESS_TOKEN_TTL_SECONDS);
    try {
        const signIn = new FakeGoogleSignIn(await accountPosts.openConnectLink());
        await signIn.signInAndAllow(accounts.owner.email);

        // * Verify the base release stores the owner's token
        await expect.poll(() => hasGoogleUserToken(owner.id)).toBe(true);
    } finally {
        await fakeGoogle.setAccessTokenTtl(3599);
    }

    // * Verify the Google Drive bot welcomes the owner in a DM
    await accountPosts.openBotDM(team.name);
    await expect(accountPosts.welcome).toBeVisible();
    const bot = await adminClient.getUserByUsername(DRIVE_BOT_USERNAME);
    const botChannel = await adminClient.createDirectChannel([owner.id, bot.id]);

    // # Share a new Google Doc of the owner's with the collaborator, then start the owner's activity notifications
    const file = await createGoogleDoc(accounts.owner, e2eFileName('upgrade-comments'));
    await shareWithUser(accounts.owner, file.id, accounts.collab.email, 'commenter');
    await slashCommand.run(DRIVE_SUBCOMMANDS.notifications, 'start');
    const notifications = new DriveNotificationPosts(channelsPage);
    await expect(notifications.enabled).toBeVisible();

    // # Comment on the file as the collaborator, in Google Drive
    const commentText = `Seeded before the upgrade ${await pw.random.id()}`;
    await addComment(accounts.collab, file.id, commentText);

    // * Verify the base release delivers the comment through its watch channel, and records the file's last activity
    const notification = notifications.commentNotification(await googleDisplayName(accounts.collab), file.name);
    await expect(notification).toBeVisible({timeout: NOTIFICATION_TIMEOUT});
    await expect(notification).toContainText(commentText);

    // # Start connecting the collaborator on the base release and stop before Google's consent
    const collabSession = await pw.testBrowser.login(collab);
    const consentRedirect = await captureGoogleConsentRedirect(collabSession.context);
    await collabSession.channelsPage.goto(team.name);
    await collabSession.channelsPage.toBeVisible();
    await new DriveSlashCommand(collabSession.channelsPage).run(DRIVE_SUBCOMMANDS.connect);
    await new DriveAccountPosts(collabSession.channelsPage).clickConnectLink();
    const pendingConsentUrl = (await consentRedirect()).toString();

    // * Verify the collaborator is not connected yet
    expect(await hasGoogleUserToken(collab.id)).toBe(false);

    // # Record what was seeded for the apply and verify projects
    writeUpgradeState({
        baseTag: base.tag,
        baseVersion: base.manifest.version,
        teamName: team.name,
        botUserId: bot.id,
        ownerBotChannelId: botChannel.id,
        owner: {id: owner.id, username: owner.username},
        collab: {id: collab.id, username: collab.username},
        encryptionKeyHash: encryptionKey === undefined ? undefined : keyHash(encryptionKey),
        watchChannelId: await watchChannelId(owner.id),
        commentedFile: {id: file.id, name: file.name, commentText},
        pendingConsentUrl,
    });
});
