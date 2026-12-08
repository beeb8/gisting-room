# Gist Room

A real-time chat room. Visitors type a name and chat. No accounts, no dependencies.

## Run it
    node server.js            # needs Node 18+, opens on port 3000

Optional settings (environment variables):
- PORT       port to use (default 3000)
- ROOM_CODE  if set, people must enter this code to join
- DATA_DIR   where messages.json is saved

## Put it online
Upload this folder to any host that runs Node (Render, Railway, Fly.io, a VPS).
Start command: `node server.js`. Keep a persistent disk or set DATA_DIR to a
persistent path if you want messages to survive restarts. Then share your
site's address; anyone who opens it can join.
