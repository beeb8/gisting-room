# Gist Room

A real-time chat room with accounts. People sign up with a username and password, then chat,
reply, share photos, send voice notes and delete their own messages.
Accounts, messages, photos and voice notes are stored in a Neon Postgres database.

## Folder layout
    server.js
    package.json
    public/index.html      <- the page must be inside a "public" folder

## Environment variables
- DATABASE_URL  (required) your Neon connection string
- ROOM_CODE     (optional) if set, people must enter it when they sign up
- PORT          (optional) default 3000
- COOKIE_INSECURE=1  only for testing on plain http (the login cookie is normally Secure)

## Run it locally
    npm install
    DATABASE_URL="postgresql://..." node server.js

The tables (users, sessions, messages, media) are created automatically on startup.

## How accounts work
- Passwords are hashed with scrypt and a random salt per user. Plain passwords are never stored or logged.
- Logging in sets a random 64-character token in an HttpOnly, Secure, SameSite=Lax cookie that lasts
  30 days. Only a hash of the token is stored in the database.
- The sender's name always comes from the account. The server ignores any name the browser sends.
- Sign-up and failed log-in attempts are limited to 10 per IP per 15 minutes.
  A single username is also locked for 15 minutes after 20 failed log-ins.
- Usernames: 3 to 20 letters, numbers or underscores, unique ignoring case. Passwords: 8 or more characters.

## Messages, photos and voice notes
- The newest 500 messages are kept. Older ones are removed together with their photos and voice notes.
- Photos and voice notes are stored in the database (up to 3 MB each) so they survive restarts.
  Photos are shrunk to 1600px in the browser first. Voice notes record up to 2 minutes
  and need https (Render provides it).
- Only the sender can delete a message. It leaves a "This message was deleted" note and the
  content is erased for everyone.

## Reactions, typing and who is online
- Tap **React** under any message to add one of 6 emojis (👍 ❤️ 😂 😮 😢 🙏). Tap it again to take it back.
  Hover over a reaction to see who used it. Reactions are stored in the `reactions` table.
- "Alice is typing…" is shown live and is never stored.
- Tap the "N people here" text at the top to see who is online.

## Your account
- **Account** (top bar) lets you change your password or delete your account.
- Changing your password logs out every other device but keeps you logged in on this one.
- Deleting your account needs your password. It erases your messages, photos, voice notes and reactions for everyone,
  and the username becomes free again.
