// Copyright (c) 2015-present Mattermost, Inc. All Rights Reserved.
// See LICENSE.txt for license information.

import {configuredGoogleAccount} from '../../lib/google/auth';
import {trashRunFiles} from '../../lib/google/drive';
import {kvDelete, stopWatchChannel, userTokenKey} from '../../lib/kv';
import {test} from '../../lib/test';
import {readUpgradeStateIfAny, removeUpgradeState} from '../../lib/upgrade';

/**
 * @objective Remove what the upgrade seed created once every upgrade check has run
 *
 * @precondition
 * Runs as the teardown of upgrade-seed, after upgrade-apply and upgrade-verify finish or are skipped
 */
test('removes the seeded data', {tag: '@upgrade'}, async () => {
    // # Stop the owner's Drive watch channel and disconnect both users, if the seed got that far
    const state = readUpgradeStateIfAny();
    const owner = configuredGoogleAccount('owner');
    if (state && owner) {
        await stopWatchChannel(owner, state.owner.id);
    }
    if (state) {
        await kvDelete(userTokenKey(state.owner.id));
        await kvDelete(userTokenKey(state.collab.id));
    }

    // # Move the Google files this run created to the owners' Drive trash
    for (const role of ['owner', 'collab'] as const) {
        const account = configuredGoogleAccount(role);
        if (account) {
            await trashRunFiles(account);
        }
    }
    removeUpgradeState();
});
