# MIME parsing corpus

Inputs for `scenarios/mime-parsing.test.ts`. Each message is delivered to an ImapKit mailbox and read back through
EmailEngine's message API.

- `mailparser-*.eml` are copied from the test fixtures of mailparser (`test/fixtures/`, MIT licensed, our own
  library). `spam.eml` and `nodemailer.eml` are left out because they carry addresses of real people.
- The other files are written for this corpus, with example.com addresses only: encoded words in several charsets and
  address groups, legacy body charsets and an unknown one, RFC 2231 file names with a related inline image and a
  forwarded message, a calendar invitation, format=flowed text, and a message without MIME headers.
