import test from 'node:test';
import assert from 'node:assert/strict';
import bcrypt from 'bcrypt';
import { resetAdminPassword } from '../reset-admin-password.js';

function fakeDatabase(account) {
    const updates = [];
    return {
        updates,
        db: {
            collection(name) {
                assert.equal(name, 'users');
                return {
                    doc(id) {
                        assert.equal(id, 'admin1');
                        return {
                            async get() {
                                return {
                                    exists: Boolean(account),
                                    data: () => account,
                                };
                            },
                            async set(update, options) {
                                updates.push({ update, options });
                            },
                        };
                    },
                };
            },
        },
    };
}

test('password reset hashes the new password and revokes existing sessions', async () => {
    const { db, updates } = fakeDatabase({
        username: 'Admin1',
        role: 'admin',
        password: 'old-hash',
        sessionsValidFrom: 2000,
    });

    await resetAdminPassword({ db, username: ' Admin1 ', password: 'new-password-123', now: 1000 });

    assert.equal(updates.length, 1);
    assert.equal(await bcrypt.compare('new-password-123', updates[0].update.password), true);
    assert.equal(updates[0].update.firstLogin, false);
    assert.equal(updates[0].update.sessionsValidFrom, 2001);
    assert.deepEqual(updates[0].options, { merge: true });
});

test('password reset rejects missing accounts, non-admins, and invalid password lengths', async () => {
    const missingAccount = fakeDatabase(null);
    await assert.rejects(
        resetAdminPassword({ db: missingAccount.db, username: 'admin1', password: 'new-password' }),
        /Admin account not found/,
    );

    const operatorAccount = fakeDatabase({ role: 'operator' });
    await assert.rejects(
        resetAdminPassword({ db: operatorAccount.db, username: 'admin1', password: 'new-password' }),
        /not an admin/,
    );

    const adminAccount = fakeDatabase({ role: 'admin' });
    await assert.rejects(
        resetAdminPassword({ db: adminAccount.db, username: 'admin1', password: 'short' }),
        /at least 8 characters/,
    );
    await assert.rejects(
        resetAdminPassword({
            db: adminAccount.db,
            username: 'admin1',
            password: 'a'.repeat(73),
        }),
        /72 UTF-8 bytes/,
    );
});
