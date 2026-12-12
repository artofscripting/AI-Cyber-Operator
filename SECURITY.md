# Security policy

## Reporting a vulnerability

Please report security problems privately, through this repository's **Security** tab
(**Report a vulnerability**), not in a public issue. Say what you found, how to reproduce it and
what an attacker could do with it. You will get an acknowledgement within three working days.

## Supported versions

Fixes go into the latest release; the page at https://artofscripting.github.io/AI-Cyber-Operator/
always serves it.

## How the page protects you

- **No server credentials in the browser.** Passwords, private keys and passphrases go straight
  to ssh-terminal, which keeps them. Exports contain no credentials and no keys.
- **Optional passphrase encryption** of everything the page stores (AES-GCM, PBKDF2-SHA256 with
  600,000 iterations); without the passphrase the data cannot be read.
- **Secret masking**: passwords, keys and tokens in command output are masked before they are
  kept in a chat or sent to the AI.
- **Content-Security-Policy** in the page itself: only its own script runs.
- **The AI endpoint and ssh-terminal are reached directly from your browser**, so they see your
  requests; choose endpoints you trust. ssh-terminal holds the credentials of your servers:
  keep its bearer token private.

## In scope

Cross-site scripting or script injection in the page (including through AI or command output),
credentials or keys reaching storage, exports or the AI unmasked, and ways around the
passphrase encryption.
