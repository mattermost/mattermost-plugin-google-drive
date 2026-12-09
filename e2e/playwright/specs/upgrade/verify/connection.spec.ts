// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {openIssuedGoogleConsent, routeGoogleSignInToFake} from '../../../lib/drive_oauth';
import {fakeGoogle} from '../../../lib/fake_google';
import {requireGoogle} from '../../../lib/google/auth';
import {e2eFileName, fileIdFromLink, getFile, GOOGLE_MIME_TYPES} from '../../../lib/google/drive';
import {hasGoogleUserToken} from '../../../lib/kv';
import {expect, test} from '../../../lib/test';
import {readUpgradeState} from '../../../lib/upgrade';
import {mattermostUserFor} from '../../../lib/users';
import {CreateFileDialog, FILE_ACCESS} from '../../../pages/create_file_dialog';
import {DriveAccountPosts} from '../../../pages/drive_account_posts';
import {DriveFilePosts} from '../../../pages/drive_file_posts';
import {DRIVE_SUBCOMMANDS, DriveSlashCommand} from '../../../pages/drive_slash_command';
import {FakeGoogleSignIn} from '../../../pages/fake_google_sign_in';

test.describe('Google connections after the upgrade', () => {
    /**
     * @objective Verify a user who connected on the base release stays connected, and the new build decrypts their stored token and refreshes its expired access token
     *
     * @precondition
     * The owner connected through Google sign-in on the base release, with an access token that has since expired; the plugin was then upgraded to the local build
     */
    test('keeps the owner connected and refreshes the token the base release stored', {tag: '@upgrade'}, async ({pw}) => {
        const state = readUpgradeState();
        const {accounts} = requireGoogle('owner');
        const {adminClient} = await pw.getAdminClient();
        const team = await adminClient.getTeamByName(state.teamName);
        const owner = await mattermostUserFor(adminClient, accounts.owner, team);
        const requestsBefore = (await fakeGoogle.requests()).length;

        // # Log in as the owner and run the connect command
        const {page, channelsPage} = await pw.testBrowser.login(owner);
        await channelsPage.goto(team.name);
        await channelsPage.toBeVisible();
        const slashCommand = new DriveSlashCommand(channelsPage);
        await slashCommand.run(DRIVE_SUBCOMMANDS.connect);

        // * Verify the plugin still finds the owner's connection
        await expect(new DriveAccountPosts(channelsPage).alreadyConnected).toBeVisible();

        // # Create a private Google Doc, which calls Google with the stored token
        await slashCommand.run(DRIVE_SUBCOMMANDS.create, 'doc');
        const fileName = e2eFileName('upgrade-doc');
        const dialog = new CreateFileDialog(page);
        await expect(dialog.heading('doc')).toBeVisible();
        await dialog.create({name: fileName, access: FILE_ACCESS.private, shareInChannel: false});

        // * Verify the Google Drive bot links the new file, and Google Drive has it in the owner's Drive
        await new DriveAccountPosts(channelsPage).openBotDM(team.name);
        const filePosts = new DriveFilePosts(channelsPage);
        await expect(filePosts.createdForYouNotice(fileName)).toBeVisible();
        const file = await getFile(accounts.owner, fileIdFromLink((await filePosts.fileLink(fileName).getAttribute('href'))!));
        expect(file.mimeType).toBe(GOOGLE_MIME_TYPES.doc);

        // * Verify Mattermost refreshed the expired access token with the stored refresh token
        const refreshes = (await fakeGoogle.requests())
            .slice(requestsBefore)
            .filter((r) => r.host.startsWith('oauth2.googleapis.com') && r.path === '/token' && r.grantType === 'refresh_token');
        expect(refreshes.length).toBeGreaterThan(0);
        expect(refreshes.every((r) => r.status === 200)).toBe(true);
    });

    /**
     * @objective Verify a Google connection a user started on the base release can be finished on the new build, so the OAuth state the base release stored is still accepted
     *
     * @precondition
     * The collaborator ran the connect command on the base release and stopped at Google's consent; the plugin was then upgraded to the local build
     */
    test('finishes a Google connection the collaborator started on the base release', {tag: '@upgrade'}, async ({pw}) => {
        const state = readUpgradeState();
        const {accounts} = requireGoogle('collab');
        const {adminClient} = await pw.getAdminClient();
        const team = await adminClient.getTeamByName(state.teamName);
        const collab = await mattermostUserFor(adminClient, accounts.collab, team);

        // # Log in as the collaborator and return to the consent page the base release sent them to
        const {context, page, channelsPage} = await pw.testBrowser.login(collab);
        await routeGoogleSignInToFake(context);
        const signIn = new FakeGoogleSignIn(await openIssuedGoogleConsent(page, state.pendingConsentUrl));

        // # Pick the collaborator's Google account and allow access
        await expect(signIn.accountChooser).toBeVisible();
        await signIn.signInAndAllow(accounts.collab.email);

        // * Verify the new build accepts the base release's OAuth state and stores the collaborator's token
        await expect.poll(() => hasGoogleUserToken(collab.id)).toBe(true);

        // * Verify the Google Drive bot welcomes the collaborator in a DM
        const accountPosts = new DriveAccountPosts(channelsPage);
        await accountPosts.openBotDM(team.name);
        await expect(accountPosts.welcome).toBeVisible();
    });
});
