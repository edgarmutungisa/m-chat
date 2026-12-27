# M Chat

Chat and mail in one installable app that keeps working without internet. Two phones can pair over a hotspot with QR codes, using no server and no mobile data.

**Live demo: https://edgarmutungisa.github.io/m-chat/**

## Get started in 3 steps

1. **Open the link once while online, then install it.** On Android or a computer, choose *Install app* in the browser menu. On iPhone, open the link in Safari and choose *Share > Add to Home Screen*. From then on it opens in Airplane Mode too.
2. **Enter your name and a handle.** There is no phone number, email or password.
3. **Connect to someone:**
   - **Far away (online):** People > *Share invite link*. When they open it you are in each other's contacts, and you connect whenever you both have M Chat open.
   - **Next to you (zero data):** use the QR handshake below.

On iPhone, the installed app keeps its own storage, separate from Safari. Install first, then create your profile inside the installed app. To use an invite there, choose People > *Add invite* and paste the link.

### Pair over a phone hotspot with no data

1. Phone A turns on its hotspot, with mobile data off if you like. Phone B joins that Wi-Fi.
2. Phone A: tap the status bar, then *Show my code*. Phone B: tap the status bar, then *Scan their code*, and scan it.
3. Phone B now shows a reply code. Phone A taps *Scan their reply* and scans it. You are connected.

Allow the camera on **both** phones. Besides scanning, that permission is what lets the browser use the phone's real local address, which a hotspot connection usually needs. If a camera is broken, use *Copy code instead* and the paste box.

Some phones and guest Wi-Fi networks stop connected devices from talking to each other ("client isolation"). If pairing fails, let the other phone host the hotspot.

## What the status bar means

| Status | Meaning |
| --- | --- |
| 🟢 Online (Global Sync Active) | The internet relay is reachable |
| 🟡 Offline – Local Hotspot P2P (X Peers Connected) | No internet, but connected directly to X people |
| ✈️ Airplane Mode – Saved Locally (X Queued) | Nothing is reachable; X messages wait on this device |

Message marks: clock = queued, one check = sent, two checks = delivered, blue checks = read. In a group, delivered and read mean by everyone.

## Good to know

- **Mail is between M Chat users.** It has subjects, CC, folders and threads, but it does not send to or receive from Gmail, Outlook or other email addresses.
- **Both people need the app open at the same moment** for a message to cross. No server holds messages for later, and browsers do not let a closed web app receive. Unsent messages wait in the outbox and go by themselves the next time you connect. In a group, any member who already has a message passes it on.
- **Sharing a group or mail thread makes you contacts.** That lets members connect directly, even when the person who added them is offline. You can block anyone in People.
- **A QR pairing lasts while both apps stay open.** After closing the app or losing the hotspot, scan again.
- **Your data lives only on your device.** Clearing the browser's data erases your messages and your identity. There is no backup or account recovery.
- **One identity per device.** Using the same profile on two devices is not supported.
- Files are limited to 25 MB each.

## Office Wi-Fi relay (optional)

If a laptop can stay on, everyone on the same Wi-Fi can connect without pairing one by one. The relay needs no internet once installed.

```
npm install
npm run relay
```

It prints two addresses. On each device, open the `https://` one once and accept the certificate warning, then enter the `wss://` one in People > Settings > Office relay. Everyone on the relay appears in each other's contacts.

The relay makes its own certificate because browsers block unencrypted connections from a secure page. iPhones may refuse a self-made certificate; use QR pairing there.

## Supabase relay (optional)

PeerJS handles online connections by default. If a network blocks direct connections, a free Supabase project can carry the encrypted traffic. Enter its URL and publishable key in Settings, or set the repository variables `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` to build them in. Never use the secret or service-role key. Its Realtime settings must allow public channels.

## How it works

```
React UI  <- live queries -  IndexedDB (Dexie)  <- projection -  Yjs document per conversation
                                                                        |
                                                              encrypted peer session
                                                                        |
                                QR hotspot   |   PeerJS (internet)   |   LAN relay   |   Supabase
```

- **Storage and sync:** each conversation is a Yjs document saved in IndexedDB. Merging the same update twice changes nothing, so re-sending can't create duplicates.
- **Identity:** an Ed25519 key pair made on the device. The public key is the user's ID, and every message is signed.
- **Encryption:** each connection does an X25519 handshake tied to both identities, then uses ChaCha20-Poly1305. Relays only see encrypted data and hashed addresses. This design has not had an independent security audit, and data at rest on the device is not encrypted.
- **QR codes:** only the ICE credentials, DTLS fingerprint and local addresses are packed into the code (about 150 to 250 characters), and the other phone rebuilds the full WebRTC description.

| Folder | Contents |
| --- | --- |
| `src/core` | Sync, sessions, pairing codes, the four transports |
| `src/ui` | Screens |
| `src/lib` | Crypto, database, media helpers |
| `server/local-relay.js` | Office Wi-Fi relay |
| `tests` | Unit tests and browser tests with real peers |

## Development

Needs Node 22 or newer.

```
npm install
npm run dev
npm test
npm run build
```

Browser tests drive an installed Chrome. Set `CHROME` to its path, build, then run `node tests/e2e.mjs hotspot` (or `online`, `relay`, `pwa`). The hotspot test runs with DNS blocked for everything except localhost.

Every push to `main` tests, builds and deploys to GitHub Pages through `.github/workflows/deploy.yml`. The base path follows the repository name, so forks work once *Settings > Pages > Source* is set to *GitHub Actions*.

## Author

Built by [Edgar Mutungisa](https://github.com/edgarmutungisa).

## License

MIT
