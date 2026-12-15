// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {ChannelsPage} from '@mattermost/playwright-lib';
import {expect, type Locator, type Response} from '@playwright/test';

export const DRIVE_SUBCOMMANDS = {
    setup: 'setup',
    about: 'about',
    connect: 'connect',
    disconnect: 'disconnect',
    create: 'create',
    notifications: 'notifications',
    help: 'help',
} as const;

export type DriveSubcommand = (typeof DRIVE_SUBCOMMANDS)[keyof typeof DRIVE_SUBCOMMANDS];

/** The `/google-drive` slash command as typed into the channel message box. */
export class DriveSlashCommand {
    static readonly trigger = '/google-drive';

    constructor(private readonly channelsPage: ChannelsPage) {}

    private get postCreate() {
        return this.channelsPage.centerView.postCreate;
    }

    /** Types the trigger and waits for the subcommand suggestions to open. */
    async openSubcommandSuggestions() {
        await this.postCreate.writeMessage(`${DriveSlashCommand.trigger} `);
        await expect(this.postCreate.suggestionList).toBeVisible();
    }

    /** The suggestion row for a subcommand (rows start with the subcommand name). */
    subcommandSuggestion(subcommand: DriveSubcommand): Locator {
        return this.postCreate.suggestionList
            .getByRole('option')
            .filter({hasText: new RegExp(`^\\s*${subcommand}\\b`)});
    }

    /** Last post in the current channel that contains the text, e.g. a command's ephemeral response. */
    response(text: string | RegExp): Locator {
        return this.channelsPage.centerView.container.getByRole('listitem').filter({hasText: text}).last();
    }

    /**
     * Sends `/google-drive <subcommand> [...args]` and waits for the server to finish handling it
     * (same approach as mattermost-server's demo plugin specs, sendDemoSlashCommand).
     */
    async run(subcommand: DriveSubcommand, ...args: string[]): Promise<Response> {
        const page = this.channelsPage.page;
        const executed = page.waitForResponse(
            (r) => r.url().includes('/api/v4/commands/execute') && r.request().method() === 'POST',
        );
        await this.postCreate.input.fill([DriveSlashCommand.trigger, subcommand, ...args].join(' '));

        // A failed command leaves "Unable to execute command." under the composer until the message is edited.
        // The rich-text editor in newer servers reports edits after a short debounce, and a send before that
        // submits the old message, which is skipped while the error is still set. The error clearing shows
        // the edit has been reported.
        await expect(this.commandFailed).toBeHidden();

        // playwright-lib's sendMessage reads the composer with inputValue(), which fails on the rich-text editor in newer servers.
        await this.postCreate.sendMessageButton.click();
        const response = await executed;

        // The webapp clears the composer and deletes the channel's draft only after the command returns.
        // Wait for that, or navigating right away can restore the command as a draft.
        if (response.ok()) {
            await expect(this.postCreate.input).toBeEmpty();
        }
        return response;
    }

    /** The error Mattermost shows under the message box when a command fails (AppError from the plugin). */
    get commandFailed(): Locator {
        return this.channelsPage.page.getByText('Unable to execute command.');
    }
}
