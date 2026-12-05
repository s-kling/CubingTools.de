import test from 'node:test';
import assert from 'node:assert/strict';
import ContactApi from '../API/API/contact.api.js';

test('one-off admin email sends escaped HTML and a plain-text alternative to one recipient', async () => {
    const api = new ContactApi({});
    let outgoing;
    api.createAdminMailTransporter = () => ({
        async sendMail(mail) {
            outgoing = mail;
            return { accepted: ['person@example.com'] };
        },
    });

    const sent = await api.sendAdminEmail({
        email: 'person@example.com',
        subject: 'A quick update',
        message: 'Hello <img src=x>\nThanks & goodbye',
        senderUsername: 'admin',
        senderName: 'Support <Admin>',
        senderDisplayRole: 'Support',
    });

    assert.equal(sent, true);
    assert.equal(outgoing.to, 'person@example.com');
    assert.equal(outgoing.subject, 'A quick update');
    assert.match(outgoing.html, /Hello &lt;img src=x&gt;<br>Thanks &amp; goodbye/);
    assert.doesNotMatch(outgoing.html, /<img src=x>/);
    assert.match(outgoing.html, /Support &lt;Admin&gt;/);
    assert.match(outgoing.text, /Hello <img src=x>/);
});

test('reply email keeps the raw recipient address while escaping it in the HTML template', async () => {
    const api = new ContactApi({});
    let outgoing;
    api.createAdminMailTransporter = () => ({
        async sendMail(mail) {
            outgoing = mail;
            return { accepted: ['person&tag@example.com'] };
        },
    });

    const sent = await api.sendReplyEmail({
        message: { email: 'person&tag@example.com', name: 'Sender', message: 'Question' },
        email: 'person&tag@example.com',
        subject: 'Re: Question',
        replyText: 'Thanks <script>alert(1)</script> & goodbye.',
        senderUsername: 'admin',
        senderName: 'Support',
        senderRole: 'admin',
    });

    assert.equal(sent, true);
    assert.equal(outgoing.to, 'person&tag@example.com');
    assert.match(outgoing.html, /Thanks &lt;script&gt;alert\(1\)&lt;\/script&gt; &amp; goodbye\./);
    assert.doesNotMatch(outgoing.html, /<script>alert/);
});
