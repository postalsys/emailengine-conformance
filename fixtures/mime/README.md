# MIME parsing corpus

Inputs for `scenarios/mime-parsing.test.ts`. Each message is delivered to an ImapKit mailbox and read back through
EmailEngine's message API.

- `mailparser-*.eml` are copied from the test fixtures of mailparser (`test/fixtures/`, MIT licensed, our own
  library). `spam.eml` and `nodemailer.eml` are left out because they carry addresses of real people.
- `bounce-*.eml`, `complaint-*.eml` and `autoreply-*.eml` are copied from EmailEngine's detection corpora
  (`test/fixtures/bounces`, `complaints`, `autoreply`), only the files that carry no real address. The complaint and
  autoreply files come from sisimai's set-of-emails (https://github.com/sisimai/set-of-emails/), BSD 2-clause, whose
  notice is kept in `LICENSE-sisimai`. Their detection (`isBounce`, `isAutoReply`, the related message) is part of the
  parsed message the golden records.
- The other files are written for this corpus, with example.com addresses only: encoded words in several charsets and
  address groups, legacy body charsets and an unknown one, RFC 2231 file names with a related inline image and a
  forwarded message, a calendar invitation, format=flowed text, a message without MIME headers, three OTP-Token samples (one valid, one with two headers, one with an http origin; only the first carries a
  passcode), and three HTML samples (`webhtml-*.eml`: hostile markup, a reply with
  quoted thread history, remote and inline images) for the web-safe rendering.
