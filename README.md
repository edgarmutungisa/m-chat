# M Chat

Chat and mail in one installable app that keeps working without internet. Two phones can pair over a hotspot with QR codes, using no server and no mobile data.

**Open M Chat: https://m-chat.pages.dev**

The earlier address, https://edgarmutungisa.github.io/m-chat/, still works. Browsers keep chats separately for each address, so to move, open the new one and choose *I already have an account*.

## Get started in 3 steps

1. **Open the link once while online, then install it.** On Android or a computer, choose *Install app* in the browser menu. On iPhone, open the link in Safari and choose *Share > Add to Home Screen*. From then on it opens in Airplane Mode too.
2. **Enter your name and a handle.** There is no phone number, email or password. Each handle belongs to one person. Already use M Chat on another device? Choose *I already have an account*.
3. **Connect to someone:**
   - **Far away (online):** People > type their @handle, or *Share invite link*. Messages reach them the next time they open M Chat, even if you have closed it.
   - **Next to you (zero data):** use the QR handshake below.

On iPhone, the installed app keeps its own storage, separate from Safari. Install first, then create your profile inside the installed app. To use an invite there, choose People > *Add invite* and paste the link.

### Pair over a phone hotspot with no data

1. Phone A turns on its hotspot, with mobile data off if you like. Phone B joins that Wi-Fi.
2. Phone A: tap the status bar, then *Show my code*. Phone B: tap the status bar, then *Scan their code*, and scan it.
3. Phone B now shows a reply code. Phone A taps *Scan their reply* and scans it. You are connected.

Allow the camera on **both** phones. Besides scanning, that permission is what lets the browser use the phone's real local address, which a hotspot connection usually needs. If a camera is broken, use *Copy code instead* and the paste box.

Some phones and guest Wi-Fi networks stop connected devices from talking to each other ("client isolation"). If pairing fails, let the other phone host the hotspot.

## Use one account on your phone and computer

1. On the new device, open M Chat and choose *I already have an account*. It shows a QR code.
2. On the device you already use, open People > *Settings* > *Link a device* and scan it. If it has no camera, copy the code and paste it.

Your chats, mail, contacts, drafts and read marks then stay the same on both, up to 5 devices.

**Save your recovery code.** People > *Settings* > *Recovery code*. If you lose every device, it brings back your account and contacts, plus any messages still waiting for you. Older messages in a chat come back when that person next writes to you, or straight away if another of your devices still has them. Anyone who has the code can use your account, and it can't be changed.

**Lost a device?** Remove it in *Settings* > *Your devices*. It is signed out and erased the next time it goes online. Someone who took the account key off it first could still read messages sent to you, so if a stranger has your unlocked phone, start a new account.

## What the status bar means

| Status | Meaning |
| --- | --- |
| 🟢 Online (Global Sync Active) | The internet is reachable |
| 🟡 Offline – Local Hotspot P2P (X Peers Connected) | No internet, but connected directly to X people |
| ✈️ Airplane Mode – Saved Locally (X Queued) | Nothing is reachable; X messages wait on this device |

Message marks: clock = queued, one check = sent, or held safely by the server, two checks = delivered, blue checks = read. In a group, delivered and read mean by everyone.

## Good to know

- **Mail is between M Chat users.** It has subjects, CC, folders and threads, but it does not send to or receive from Gmail, Outlook or other email addresses.
- **Messages wait for people who are away.** A small server keeps them encrypted for up to 30 days and deletes each one as soon as all of that person's devices have it. Nothing pops up while M Chat is closed: messages arrive when it is opened.
- **Photos and files go straight between devices,** so both people need M Chat open at the same moment for those. The message itself still arrives first.
- **Hotspot pairing never uses the server.** It works the same with no internet at all.
- **Sharing a group or mail thread makes you contacts.** That lets members connect directly, even when the person who added them is offline. You can block anyone in People.
- **A QR pairing lasts while both apps stay open.** After closing the app or losing the hotspot, scan again.
- **Your messages live on your devices.** Clearing the browser's data erases them there. Another linked device or your recovery code brings the account back.
- **Press and hold a message** (or right-click it) to react, reply, forward, copy or delete it. *Delete for me* clears it from your own devices. *Delete for everyone* works on messages you sent, and takes effect on each device when it next connects. It can't undo what someone already read or saved.
- Files are limited to 25 MB each. People > *Settings* > *Storage* shows the space used and deletes old photos and files from that device. It warns you about files you sent that someone may not have received yet.

## The server

[`server/cloud`](server/cloud) runs on Cloudflare's free plan, which needs no payment card. If a day's free allowance runs out, Cloudflare refuses further requests until midnight UTC instead of charging. Messages wait on the sender's device meanwhile, and direct connections and hotspot pairing carry on.

To stay inside the allowance, new accounts are refused after 200 (`MAX_ACCOUNTS` in `wrangler.jsonc`).

The server can see account IDs, handles, message sizes and times. It can't see names, text, subjects or files.

To run your own, create a free Cloudflare account, put your site's address in `ORIGINS` in `wrangler.jsonc`, then:

```
cd server/cloud
npm install
npx wrangler login
npx wrangler deploy
```

Set the address it prints as the repository variable `VITE_SERVER_URL` and run the deploy workflow again. Without it, the app still works, but both people must be connected at the same moment and handles, linked devices and recovery are switched off.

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

Whoever is not connected directly:  sealed post  ->  server  ->  each of their devices
```

- **Storage and sync:** each conversation is a Yjs document saved in IndexedDB. Merging the same update twice changes nothing, so re-sending can't create duplicates.
- **Identity:** an Ed25519 key pair made on the device. The public key is the user's ID, and every message is signed.
- **Encryption:** each connection does an X25519 handshake tied to both identities, then uses ChaCha20-Poly1305. Relays only see encrypted data and hashed addresses. This design has not had an independent security audit, and data at rest on the device is not encrypted.
- **Sealed post:** anything sent through the server is encrypted to the recipient's key and proves who sent it. Unlike a direct connection, it has no forward secrecy: someone who gets an account key could read post they had recorded earlier.
- **Several devices:** all of a person's devices hold the same account key and a device number. Contacts, labels, drafts and the profile live in a private Yjs document only those devices share.
- **QR codes:** only the ICE credentials, DTLS fingerprint and local addresses are packed into the code (about 150 to 250 characters), and the other phone rebuilds the full WebRTC description.

| Folder | Contents |
| --- | --- |
| `src/core` | Sync, sessions, pairing codes, the four transports |
| `src/ui` | Screens |
| `src/lib` | Crypto, database, media helpers |
| `server/cloud` | Server for handles, waiting messages and linked devices |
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

Browser tests drive an installed Chrome. Set `CHROME` to its path, build, then run `node tests/e2e.mjs hotspot` (or `online`, `relay`, `pwa`, `server`). The server test runs the real server code on your computer; the top of `tests/e2e.mjs` says how to build for it. The hotspot test runs with DNS blocked for everything except localhost.

Every push to `main` tests, builds and deploys to GitHub Pages through `.github/workflows/deploy.yml`. The base path follows the repository name, so forks work once *Settings > Pages > Source* is set to *GitHub Actions*.

https://m-chat.pages.dev is published separately to Cloudflare Pages. Run `npm run publish:pages`, which builds it, checks the build and uploads it.

## Author

Built by [Edgar Mutungisa](https://github.com/edgarmutungisa).

## License

MIT
