---
module: packaging
tags: [codesign, tcc, microphone, ad-hoc, self-signed, release]
problem_type: platform-integration
---

# Self-signed cert for a stable code identity (TCC permissions survive updates)

## Symptom

After every Argus update, Claude's voice mode inside a session asked for microphone access again.

## Cause

Argus has no Apple Developer ID (see the no-Developer-ID decision). Releases were ad-hoc signed, and an
ad-hoc designated requirement is the build's cdhash:

```
designated => cdhash H"bf4384ee…"
```

TCC stores the grant against that requirement. The next release has a new cdhash, so the stored
grant no longer matches. `tccd` logs it exactly:

```
Failed to match existing code requirement for subject com.antonio.argus and service kTCCServiceMicrophone
AUTHREQ_PROMPTING … responsible_path=/Applications/Argus.app/Contents/MacOS/Argus
```

The subject is the Argus bundle, not `claude` or `argusd`: TCC attributes a child process's access
to the *responsible process*, and the agent's pty chain leads back to Argus. The same root cause
was behind the keychain prompt (`use-mock-keychain`) and the terminal-notifier stash, both of which
worked around it per symptom. TCC has no app-side workaround, so this time the identity itself had
to become stable.

## Fix

Sign with one long-lived **self-signed** code-signing cert instead of ad-hoc. The designated
requirement becomes:

```
designated => identifier "com.antonio.argus" and certificate root = H"515ad127…"
```

That is the same on every release, so TCC keeps its grants. The cert is untrusted
(`CSSMERR_TP_NOT_TRUSTED`), which doesn't matter: `codesign` signs by SHA-1 anyway, and the
requirement matches on the hash, not on trust. Gatekeeper behaviour is unchanged (still
"unidentified developer", same as ad-hoc). It costs nothing.

- `electron/afterPack.cjs` signs with `ARGUS_SIGN_IDENTITY` (+ `--keychain $ARGUS_SIGN_KEYCHAIN`)
  when set, otherwise ad-hoc. The terminal-notifier stash is unchanged: its committed signature is
  still kept out of the re-sign.
- `release.yml` "Import self-signed code signing cert" decodes secret `ARGUS_SIGN_P12` (base64 .p12)
  with `ARGUS_SIGN_P12_PASSWORD` into a temp keychain and exports the identity. "Verify stable code
  identity" fails the release if either DMG's requirement isn't cert-based.
- No hardened runtime (`--options runtime` is not passed), so library validation is not enforced
  and node-pty / tmux / argusd load as before.

## Cert

- Subject `CN=Argus Self-Signed Code Signing, O=Argus`, RSA 2048, EKU `codeSigning`, valid until
  2046-11-25. SHA-1 `515AD12737132DA548346F752778235D4A01AFEA`.
- The master copy is on the maintainer's machine in `~/.argus-signing/` (key, cert, .p12, password).
  **Keep a backup outside GitHub.** A lost or replaced cert changes the requirement, and every user
  re-grants permissions once.
- Anyone holding the .p12 can sign a binary that inherits Argus's TCC grants. Treat it like any
  signing key.
- `.p12` was exported with `openssl pkcs12 -export -legacy` so `security import` accepts it.

## Gotchas

- Switching from ad-hoc to the cert re-prompts once, on the first cert-signed release.
- `security find-identity -v` hides the cert (it shows only *valid*, i.e. trusted, identities). Use
  the unfiltered list.
- `--deep` doesn't sign Mach-Os under `Contents/Resources/` (argusd, tmux). They stay covered by the
  resource seal, and TCC doesn't attribute to them.
- Local `npm run package:mac` stays ad-hoc unless you import the .p12 into a keychain and set both
  env vars.
