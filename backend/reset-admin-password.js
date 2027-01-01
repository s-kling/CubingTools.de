import bcrypt from 'bcrypt';
import { emitKeypressEvents } from 'node:readline';
import { pathToFileURL } from 'node:url';

const BCRYPT_ROUNDS = 12;
const MAX_BCRYPT_BYTES = 72;

export async function resetAdminPassword({ db, username, password, now = Date.now() }) {
    if (typeof username !== 'string' || !username.trim()) {
        throw new Error('A username is required.');
    }
    if (typeof password !== 'string' || password.length < 8) {
        throw new Error('Password must be at least 8 characters.');
    }
    if (Buffer.byteLength(password, 'utf8') > MAX_BCRYPT_BYTES) {
        throw new Error('Password must be no more than 72 UTF-8 bytes.');
    }

    const doc = db.collection('users').doc(username.trim().toLowerCase());
    const snapshot = await doc.get();
    if (!snapshot.exists) throw new Error('Admin account not found.');

    const user = snapshot.data();
    if (user.role !== 'admin') throw new Error('The specified account is not an admin.');

    const passwordHash = await bcrypt.hash(password, BCRYPT_ROUNDS);
    const sessionsValidFrom = Math.max(now, (Number(user.sessionsValidFrom) || 0) + 1);
    await doc.set(
        {
            password: passwordHash,
            firstLogin: false,
            sessionsValidFrom,
        },
        { merge: true },
    );
}

function promptHidden(question) {
    const input = process.stdin;
    const output = process.stdout;
    emitKeypressEvents(input);
    input.setRawMode(true);
    input.resume();
    output.write(question);

    return new Promise((resolve, reject) => {
        let value = '';
        const finish = (error) => {
            input.removeListener('keypress', onKeypress);
            input.setRawMode(false);
            input.pause();
            output.write('\n');
            if (error) reject(error);
            else resolve(value);
        };
        const onKeypress = (chunk, key = {}) => {
            if (key.ctrl && (key.name === 'c' || key.name === 'd')) {
                finish(new Error('Password reset cancelled.'));
            } else if (key.name === 'return' || key.name === 'enter') {
                finish();
            } else if (key.name === 'backspace') {
                value = Array.from(value).slice(0, -1).join('');
            } else if (!key.ctrl && !key.meta && chunk) {
                value += chunk.replace(/[\u0000-\u001f\u007f]/g, '');
            }
        };
        input.on('keypress', onKeypress);
    });
}

async function main() {
    const [username, ...extraArgs] = process.argv.slice(2);
    if (!username || extraArgs.length > 0) {
        throw new Error('Usage: npm run admin:reset-password -- <username>');
    }
    if (!process.stdin.isTTY || !process.stdout.isTTY || !process.stdin.setRawMode) {
        throw new Error('Run this command in an interactive terminal to enter the password securely.');
    }

    const password = await promptHidden('New password (input hidden): ');
    const confirmation = await promptHidden('Confirm password (input hidden): ');
    if (password !== confirmation) throw new Error('Passwords do not match.');

    const { db } = await import('./firebase.js');
    await resetAdminPassword({ db, username, password });
    console.log('Admin password reset successfully. Existing sessions have been invalidated.');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
    main().catch((error) => {
        console.error(`Password reset failed: ${error.message}`);
        process.exitCode = 1;
    });
}
