# dind-kanban

A browser Kanban board showing the tasks the lead assigns to the mesh agents, updating live.

The task broker appends one JSON event per line to `events.jsonl`. The server reduces those events into board state and pushes changes to browsers over Server-Sent Events (SSE).

- Columns: Assigned → Working → Done | Blocked | Cancelled
- Zero dependencies. Node 26+, plain HTML/CSS/ES modules, no build step.

## Run

    KANBAN_EVENTS=/stack/state/assign/events.jsonl KANBAN_ASSIGN_DIR=/stack/state/assign npm start
    # http://<host>:7100

`npm run demo` writes fake tasks to a temp log so you can watch the board move without the mesh.

## Test

    npm test

## Mesh integration

The board reads the event log that the mesh task broker writes. `integration/broker-events.patch`
adds that log to the broker (`tasks.mjs` and `mesh-claude.mjs` in the stack's `agent/` folder).
Apply it on the host, then restart the lead's `mesh-claude.mjs serve`:

    cd <stack>/agent && patch -p1 < <dind-kanban>/integration/broker-events.patch

Running in the dind container (Node 26 from the agent image; the state dir is mounted read-only):

    docker run -d --name kanban --restart unless-stopped --user 0:0 --entrypoint node \
      -e KANBAN_EVENTS=/stack/state/assign/events.jsonl -e KANBAN_ASSIGN_DIR=/stack/state/assign \
      -p 7100:7100 -v /stack/workspace/lead/dind-kanban:/app:ro \
      -v /stack/state/assign:/stack/state/assign:ro -w /app pi-agent bin/kanban.mjs
