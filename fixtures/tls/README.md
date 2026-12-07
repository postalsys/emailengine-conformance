# TLS fixtures

Throwaway test material for `scenarios/ui-tls.test.ts`, never used to protect anything.

- `upload.crt` / `upload.key`: a self-signed certificate for `upload.example.com`, valid for 100 years, and its key.
- `other.key`: an unrelated key, uploaded with `upload.crt` to check that a mismatched pair is refused.

Made once with `openssl req -x509 -newkey rsa:2048 -nodes -days 36500 -subj "/CN=upload.example.com"
-addext "subjectAltName=DNS:upload.example.com"` and `openssl genpkey -algorithm RSA`.
