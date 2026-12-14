# Privacy Policy — TEMPLATE — NEEDS COUNSEL REVIEW

> Template only. Not legal advice. Counsel must verify against actual data flows
> (relay vs P2P, logging, TURN) and GDPR / China PIPL / other regimes before use.

# YoYoRemote Privacy Policy

Last updated: [DATE]

## What data is involved in a remote session

Remote control inherently involves sensitive data. Depending on features enabled:

- **Screen/video frames** of the host device (may contain anything on screen).
- **Input events** (keystrokes, mouse, gamepad, pen) typed into the host.
- **Clipboard** contents (text and images) if clipboard sync is enabled.
- **Audio** (system/host microphone) if audio streaming is enabled.
- **Files** transferred between devices.
- **Terminal** session contents if the terminal feature is used.
- **Device/session metadata**: device names, assist/session codes, IP addresses,
  TURN/relay allocation data, connection timestamps, error/diagnostic logs.

## Relay vs peer-to-peer

- In **P2P mode**, encrypted media flows directly between devices; a signalling
  or rendezvous server (if used) may see only connection metadata.
- In **relay mode**, media is forwarded through a relay/TURN server. With
  end-to-end (zero-knowledge) encryption the relay cannot read session content;
  without E2EE it can. [CONFIRM actual deployment and state it precisely.]
- Self-hosted instances: the operator of that instance is the data controller
  for its logs/metadata.

## Retention

[COUNSEL TO COMPLETE per deployment:] state exactly what logs are kept
(signalling, relay, error), for how long, and deletion procedures. Default
recommendation: minimise — no screen/clipboard/audio retention server-side;
short-lived connection metadata only.

## Guest-assist consent

Guest-assist ("quick assist") sessions are designed for help-desk style use:
the host/guest must explicitly accept each session, codes are single-purpose
and time-limited, and the host can disconnect at any time. Users must not use
guest-assist to access a device they are not authorised to control. Session
recording, if ever enabled, requires separate notice and consent.

## Your choices

Disable clipboard/audio/file/terminal features per session; use unattended
access only on devices you own/control; review connected devices and revoke
sessions.

## GDPR notes (EEA/UK)

Identify controller/processor roles per deployment, lawful basis, data-subject
rights (access/erasure/portability), transfers, and DPO/contact. [COUNSEL.]

## China PIPL notes

If offered in/to mainland China: personal-information handler obligations,
separate consent for sensitive personal information (screen content, biometrics
if any), cross-border transfer rules, and filing requirements. [COUNSEL.]

## Security

Encryption in transit (TLS/WebRTC DTLS-SRTP), optional/zero-knowledge E2EE for
session content [confirm], token/session revocation, TOTP 2FA where enabled.
No system is perfectly secure; protect your codes and devices.

## Contact / changes

[COUNSEL TO COMPLETE.]
