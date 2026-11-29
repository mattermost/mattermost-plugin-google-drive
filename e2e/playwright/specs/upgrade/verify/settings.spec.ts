// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {PLUGIN_ID} from '../../../lib/drive_plugin';
import {requireGoogle} from '../../../lib/google/auth';
import {expect, test} from '../../../lib/test';
import {keyHash, readUpgradeState, storedPluginSettings, UPGRADE_SETTINGS} from '../../../lib/upgrade';
import {DRIVE_BOT_USERNAME} from '../../../pages/drive_account_posts';

test.describe('settings and activation after the upgrade', () => {
    /**
     * @objective Verify the plugin settings set on the base release, and the encryption key it generated, survive the new build's activation defaults
     *
     * @precondition
     * The base release was configured with non-default rate limits and generated its encryption key on activation; the upgrade did not reconfigure the plugin
     */
    test('keeps the base release settings and its generated encryption key', {tag: '@upgrade'}, async ({pw}) => {
        const state = readUpgradeState();
        const {oauth} = requireGoogle();
        const {adminClient} = await pw.getAdminClient();

        // # Read the plugin settings through the API
        const config = await adminClient.getConfig();
        const settings = config.PluginSettings.Plugins?.[PLUGIN_ID] as Record<string, unknown> | undefined;

        // * Verify the OAuth client and the non-default rate limits are unchanged (activation fills in defaults only when unset)
        expect(settings?.googleoauthclientid).toBe(oauth.googleOAuthClientId);
        expect(settings?.queriesperminute).toBe(UPGRADE_SETTINGS.queriesPerMinute);
        expect(settings?.burstsize).toBe(UPGRADE_SETTINGS.burstSize);
        expect(settings?.googleoauthclientsecret).toBeTruthy();
        expect(settings?.encryptionkey).toBeTruthy();

        // * Verify the plugin is still enabled
        expect(config.PluginSettings.PluginStates?.[PLUGIN_ID]?.Enable).toBe(true);

        // * Verify the stored encryption key is the one the base release generated (compose stack only: read unmasked through mmctl)
        const stored = storedPluginSettings();
        if (stored && state.encryptionKeyHash) {
            expect(keyHash(stored.encryptionkey as string)).toBe(state.encryptionKeyHash);
        }
    });

    /**
     * @objective Verify activating the new build reuses the Google Drive bot the base release created
     *
     * @precondition
     * The base release created the bot on activation and DMed the owner from it; the plugin was then upgraded to the local build
     */
    test('keeps the Google Drive bot and its DM channel', {tag: '@upgrade'}, async ({pw}) => {
        const state = readUpgradeState();
        const {adminClient} = await pw.getAdminClient();

        // # Look up the Google Drive bot and its DM channel with the owner
        const bot = await adminClient.getUserByUsername(DRIVE_BOT_USERNAME);
        const channel = await adminClient.createDirectChannel([state.owner.id, bot.id]);

        // * Verify it is the same, active bot account and the same DM channel
        expect(bot.id).toBe(state.botUserId);
        expect(bot.delete_at).toBe(0);
        expect(channel.id).toBe(state.ownerBotChannelId);
    });
});
