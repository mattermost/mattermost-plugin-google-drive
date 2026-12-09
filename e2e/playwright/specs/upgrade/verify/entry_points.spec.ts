// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {findPluginBundle} from '../../../lib/drive_plugin';
import {requireGoogle} from '../../../lib/google/auth';
import {e2eFileName, findFilesByNamePrefix} from '../../../lib/google/drive';
import {postWithFiles} from '../../../lib/posts';
import {expect, test} from '../../../lib/test';
import {bundleManifest, readUpgradeState} from '../../../lib/upgrade';
import {mattermostUserFor} from '../../../lib/users';
import {DRIVE_SUBCOMMANDS, DriveSlashCommand} from '../../../pages/drive_slash_command';
import {openUploadAction, UPLOAD_ACTIONS, UploadFileDialog, UploadPosts} from '../../../pages/upload_dialogs';

test.describe('entry points after the upgrade', () => {
    /**
     * @objective Verify the slash command and the post menu action of the new build work for a user connected on the base release
     *
     * @precondition
     * The owner connected on the base release; the plugin was then upgraded to the local build
     */
    test('serves the slash command and the upload post action to a user connected on the base release', {tag: '@upgrade'}, async ({pw}) => {
        const state = readUpgradeState();
        const {accounts} = requireGoogle('owner');
        const {adminClient} = await pw.getAdminClient();
        const team = await adminClient.getTeamByName(state.teamName);
        const owner = await mattermostUserFor(adminClient, accounts.owner, team);

        // # Log in as the owner and open the slash command's suggestions
        const {page, channelsPage} = await pw.testBrowser.login(owner);
        await channelsPage.goto(team.name);
        await channelsPage.toBeVisible();
        const slashCommand = new DriveSlashCommand(channelsPage);
        await slashCommand.openSubcommandSuggestions();

        // * Verify the connected user is offered the subcommands
        for (const subcommand of [DRIVE_SUBCOMMANDS.create, DRIVE_SUBCOMMANDS.notifications, DRIVE_SUBCOMMANDS.disconnect]) {
            await expect(slashCommand.subcommandSuggestion(subcommand)).toBeVisible();
        }

        // # Ask the plugin for its build information
        await slashCommand.run(DRIVE_SUBCOMMANDS.about);

        // * Verify the running plugin is the local build
        await expect(slashCommand.response(bundleManifest(findPluginBundle()).version)).toBeVisible();

        // # Post a file in Town Square and upload it to Google Drive from the post menu
        const channel = await adminClient.getChannelByName(team.id, 'town-square');
        const fileName = `${e2eFileName('upgrade-upload')}.txt`;
        const postId = await postWithFiles(owner, channel.id, `File to upload ${await pw.random.id()}`, [fileName]);
        await openUploadAction(channelsPage, postId, UPLOAD_ACTIONS.file);
        const dialog = new UploadFileDialog(page);
        await expect(dialog.heading).toBeVisible();
        await dialog.upload(fileName);

        // * Verify the plugin confirms the upload and the file is in the owner's Google Drive
        await expect(new UploadPosts(channelsPage).fileUploaded).toBeVisible();
        expect((await findFilesByNamePrefix(accounts.owner, fileName)).map((f) => f.name)).toEqual([fileName]);
    });
});
