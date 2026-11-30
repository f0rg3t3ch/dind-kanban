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
