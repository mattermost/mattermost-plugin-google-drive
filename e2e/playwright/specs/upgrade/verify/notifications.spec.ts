// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {requireGoogle} from '../../../lib/google/auth';
import {addComment, createGoogleDoc, e2eFileName, getComment, googleDisplayName, shareWithUser} from '../../../lib/google/drive';
import {postsBy} from '../../../lib/posts';
import {expect, test} from '../../../lib/test';
import {readUpgradeState} from '../../../lib/upgrade';
import {mattermostUserFor} from '../../../lib/users';
import {DriveAccountPosts} from '../../../pages/drive_account_posts';
import {DriveNotificationPosts, ReplyToCommentDialog} from '../../../pages/drive_notification_posts';
import {DRIVE_SUBCOMMANDS, DriveSlashCommand} from '../../../pages/drive_slash_command';

// Drive push can take a few seconds to reach the plugin, which then reads the changes feed and Drive Activity.
const NOTIFICATION_TIMEOUT = 60_000;

test.describe('activity notifications after the upgrade', () => {
    /**
     * @objective Verify the Drive watch channel the base release registered still delivers comments, that the file's last activity it stored still filters out the comment it already posted, and that replying still works
     *
     * @precondition
     * On the base release the owner started notifications and got a DM for a comment on their Doc; the plugin was then upgraded to the local build
     */
    test('delivers a new comment through the base release watch channel without repeating the seeded one', {tag: '@upgrade'}, async ({pw}) => {
        const state = readUpgradeState();
        const {accounts} = requireGoogle('owner', 'collab');
        const {adminClient} = await pw.getAdminClient();
        const team = await adminClient.getTeamByName(state.teamName);
        const owner = await mattermostUserFor(adminClient, accounts.owner, team);
        const since = Date.now();

        // # Log in as the owner and open the Google Drive bot DM
        const {page, channelsPage} = await pw.testBrowser.login(owner);
        await new DriveAccountPosts(channelsPage).openBotDM(team.name);

        // # Comment again on the seeded file as the collaborator, in Google Drive
        const commentText = `Posted after the upgrade ${await pw.random.id()}`;
        const comment = await addComment(accounts.collab, state.commentedFile.id, commentText);

        // * Verify the Google Drive bot DMs the owner the new comment, in the DM channel the base release used
        const notifications = new DriveNotificationPosts(channelsPage);
        const notification = notifications.commentNotification(await googleDisplayName(accounts.collab), state.commentedFile.name);
        await expect(notification).toContainText(commentText, {timeout: NOTIFICATION_TIMEOUT});
        const botPosts = await postsBy(adminClient, state.ownerBotChannelId, state.botUserId, since);
        expect(botPosts.filter((p) => p.includes(commentText))).toHaveLength(1);

        // * Verify the comment the base release already posted is in the DM once, so neither the upgrade nor the new comment replayed it
        const allBotPosts = await postsBy(adminClient, state.ownerBotChannelId, state.botUserId);
        expect(allBotPosts.filter((p) => p.includes(state.commentedFile.commentText))).toHaveLength(1);

        // # Reply to the new comment from the DM
        await notifications.openReplyDialog(notification);
        const dialog = new ReplyToCommentDialog(page);
        await expect(dialog.heading).toBeVisible();
        const replyText = `Reply after the upgrade ${await pw.random.id()}`;
        await dialog.reply(replyText);

        // * Verify the reply was added to the comment thread in Google Drive, written by the owner
        const ownerName = await googleDisplayName(accounts.owner);
        await expect
            .poll(async () => (await getComment(accounts.collab, state.commentedFile.id, comment.id)).replies.find((r) => r.content === replyText)?.author.displayName)
            .toBe(ownerName);
    });

    /**
     * @objective Verify the base release's watch channel delivers a share made after the upgrade, and the new build still treats notifications as started
     *
     * @precondition
     * On the base release the owner started notifications; the plugin was then upgraded to the local build
     */
    test('notifies the owner of a new share and keeps notifications started', {tag: '@upgrade'}, async ({pw}) => {
        const state = readUpgradeState();
        const {accounts} = requireGoogle('owner', 'collab');
        const {adminClient} = await pw.getAdminClient();
        const team = await adminClient.getTeamByName(state.teamName);
        const owner = await mattermostUserFor(adminClient, accounts.owner, team);

        // # Log in as the owner and open the Google Drive bot DM
        const {channelsPage} = await pw.testBrowser.login(owner);
        await new DriveAccountPosts(channelsPage).openBotDM(team.name);

        // # Create a Google Doc as the collaborator and share it with the owner, in Google Drive
        const file = await createGoogleDoc(accounts.collab, e2eFileName('upgrade-shared'));
        await shareWithUser(accounts.collab, file.id, accounts.owner.email, 'reader');

        // * Verify the Google Drive bot DMs the owner that the collaborator shared the file
        const notifications = new DriveNotificationPosts(channelsPage);
        const notification = notifications.sharedNotification(file.name);
        await expect(notification).toBeVisible({timeout: NOTIFICATION_TIMEOUT});
        await expect(notification).toContainText(await googleDisplayName(accounts.collab));

        // # Start notifications again
        await new DriveSlashCommand(channelsPage).run(DRIVE_SUBCOMMANDS.notifications, 'start');

        // * Verify the new build reads the base release's watch channel as valid and does not register another
        await expect(notifications.alreadyEnabled).toBeVisible();
    });
});
