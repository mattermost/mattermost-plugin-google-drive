// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import type {Client4} from '@mattermost/client';

import {configuredGoogleAccount} from '../../lib/google/auth';
import type {GoogleAccount} from '../../lib/google/auth';
import {trashRunFiles} from '../../lib/google/drive';
import {kvDelete, stopWatchChannel, userTokenKey} from '../../lib/kv';
import {test} from '../../lib/test';
import {removeUpgradeState} from '../../lib/upgrade';

/** The Mattermost user mapped to the Google account, or undefined if none exists yet. */
async function mattermostUserIdFor(adminClient: Client4, account: GoogleAccount): Promise<string | undefined> {
    try {
        return (await adminClient.getUserByEmail(account.email)).id;
    } catch (err) {
        if ((err as {status_code?: number}).status_code === 404) {
            return undefined;
        }
        throw err;
    }
}

/**
 * @objective Remove what the upgrade seed created once every upgrade check has run
 *
 * @precondition
 * Runs as the teardown of upgrade-seed, after upgrade-apply and upgrade-verify finish or are skipped
 */
test('removes the seeded data', {tag: '@upgrade'}, async ({pw}) => {
    // Users are looked up by email rather than read from the state file, so a seed that failed
    // after connecting the owner but before writing the state is still cleaned up.
    const {adminClient} = await pw.getAdminClient();

    // Each step runs even if an earlier one failed (the project has no retries); the errors are reported at the end.
    const errors: string[] = [];
    const attempt = async (step: string, run: () => Promise<unknown>) => {
        try {
            await run();
        } catch (err) {
            errors.push(`${step}: ${err instanceof Error ? err.message : String(err)}`);
        }
    };

    for (const role of ['owner', 'collab'] as const) {
        const account = configuredGoogleAccount(role);
        if (!account) {
            continue;
        }
        let userId: string | undefined;
        await attempt(`look up the ${role}'s Mattermost user`, async () => {
            userId = await mattermostUserIdFor(adminClient, account);
        });
        if (userId) {
            const id = userId;

            // # Stop the user's Drive watch channel, if any, and disconnect them.
            // A failed stop leaves the watch channel's KV row, so the next seed's reset can stop it.
            await attempt(`stop the ${role}'s watch channel`, () => stopWatchChannel(account, id));
            await attempt(`delete the ${role}'s token`, () => kvDelete(userTokenKey(id)));
        }

        // # Move the Google files this run created to the account's Drive trash
        await attempt(`trash the ${role}'s run files`, () => trashRunFiles(account));
    }
    removeUpgradeState();

    if (errors.length > 0) {
        throw new Error(`Upgrade cleanup was incomplete:\n${errors.join('\n')}`);
    }
});
