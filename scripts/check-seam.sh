#!/usr/bin/env bash
# ADR-0001 invariant, mechanically enforced.
#
#   "grep -ri telegram packages/daemon/src returns zero hits, forever."
#
# The Daemon and the Control Protocol must contain no IM vocabulary at all: not
# in code, not in types, not in comments. If this check fails, the fix is never
# to rename the identifier — it is to move the concept into the Connector.
set -uo pipefail

cd "$(dirname "$0")/.."

# The canonical check from ROADMAP Phase 1, plus the platform nouns that would
# leak the same way if someone reached for a synonym.
PATTERNS=(
  telegram
  botfather
  callback_query
  inline_keyboard
  chat_id
  sendmessage
  getupdates
  answercallbackquery
  '\bbot token\b'
  # The same rule for every other platform Boss Agent speaks: the noun belongs in the
  # Connector, never above the seam.
  '\bfeishu\b'
  '\blark\b'
  larksuite
  open_id
  '\bdingtalk\b'
  dingtalkclient
  '\bstaff id\b'
  staffid
  dtmd
)

# The Hub sits above the seam too (ADR-0008): it relays Control Protocol events to
# the page and apps and must not learn any IM platform or agent wire format either.
# The Assistant sits above it as well (ADR-0032): its loop and tools read the fleet
# and learn no IM platform and no agent wire format either.
SCOPE=(packages/daemon/src packages/protocol/src packages/hub/src packages/hub/web packages/assistant/src)

status=0
for pattern in "${PATTERNS[@]}"; do
  if hits=$(grep -rniE "$pattern" "${SCOPE[@]}" 2>/dev/null); then
    echo "ADR-0001 violation: IM vocabulary '$pattern' found above the Control Protocol seam:" >&2
    echo "$hits" >&2
    echo >&2
    status=1
  fi
done

if [ "$status" -ne 0 ]; then
  echo "See docs/adr/0001-control-protocol-connector-seam.md." >&2
  exit 1
fi

echo "ADR-0001 seam intact: no IM vocabulary in ${SCOPE[*]}"

# The same seam downstream (ADR-0007): the Daemon drives agents through the Agent
# Adapter port and must not learn any one agent's wire format. Agent *names* appear
# above it as opaque config keys; their envelopes, methods and hook shapes may not.
AGENT_PATTERNS=(
  stream-json
  stream_event
  control_request
  include-partial-messages
  hookSpecificOutput
  permission_suggestions
  AskUserQuestion
  app-server
  'thread/(start|resume)'
  'turn/(start|interrupt|completed)'
  requestApproval
  requestUserInput
  'elicitation/create'
)

for pattern in "${AGENT_PATTERNS[@]}"; do
  if hits=$(grep -rniE -- "$pattern" "${SCOPE[@]}" 2>/dev/null); then
    echo "ADR-0007 violation: agent wire vocabulary '$pattern' found above the Agent Adapter seam:" >&2
    echo "$hits" >&2
    echo >&2
    status=1
  fi
done

if [ "$status" -ne 0 ]; then
  echo "See docs/adr/0007-codex-via-app-server.md." >&2
  exit 1
fi

echo "ADR-0007 seam intact: no agent wire vocabulary in ${SCOPE[*]}"

# ADR-0013, ADR-0032, ADR-0037: the Assistant decides nothing. It may draft an answer in
# its own words, but neither its model loop and tools, nor the Hub's reads and card
# intake for it, may hold a call that decides or withdraws an Approval, answers a
# question, or fills in a form: only the Operator's Send does, in
# packages/hub/src/assistant-answers.ts. The endpoints and the decision words are
# refused outright, so the capability cannot be added by accident, in code or in a tool
# description.
ASSISTANT_SCOPE=(packages/assistant/src packages/hub/src/fleet-view.ts packages/hub/src/fleet-admin.ts packages/hub/src/assistant-host.ts packages/hub/src/assistant-proposals.ts packages/hub/src/assistant-direct.ts)
DECISION_PATTERNS=(
  'plan\.respond'
  'sessions/[^ "'"'"'`]*/plan'

  'approvals/[^ "'"'"'`]*/(decide|cancel)'
  'approval\.(decide|cancel)\b'
  'allow_once'
  'allow_session'
  '"decision"'
  "'decision'"
)

for pattern in "${DECISION_PATTERNS[@]}"; do
  if hits=$(grep -rniE -- "$pattern" "${ASSISTANT_SCOPE[@]}" 2>/dev/null); then
    echo "ADR-0013 violation: a decision '$pattern' found in the Assistant's packages:" >&2
    echo "$hits" >&2
    echo >&2
    status=1
  fi
done

if [ "$status" -ne 0 ]; then
  echo "See docs/adr/0013-the-assistant-decides-nothing.md." >&2
  exit 1
fi

echo "ADR-0013 intact: nothing in ${ASSISTANT_SCOPE[*]} decides an Approval"

# ADR-0032, ADR-0036, ADR-0039: what the model reaches sends no command and changes
# nothing of itself. Its loop, its tools, the Hub's reads for it and its card intake may
# not start, prompt, interrupt or end a task, nor call the Client API with anything but
# a GET: the Operator's Start and Confirm do, in packages/hub/src/assistant-cards.ts and
# packages/hub/src/assistant-actions.ts, and the changes the Secretary makes at once go
# through packages/hub/src/assistant-direct.ts alone, checked below.
COMMAND_SCOPE=(packages/assistant/src packages/hub/src/fleet-view.ts packages/hub/src/fleet-admin.ts packages/hub/src/assistant-host.ts packages/hub/src/assistant-proposals.ts)
COMMAND_PATTERNS=(
  "'session\.create'"
  "'prompt\.submit'"
  "'turn\.interrupt'"
  "'session\.kill'"
  '\bcommand\('
  'registry\.send\b'
  '\b(startSession|submitText|startCard|confirmCard|retryStep|confirmActionsCard|confirmAnswerCard|confirmCommandCard|handFiles|storeAttachment)\b'
  "'exec\.run'"
  '\b(callApi|handleApi|INTERNAL_ACCOUNT)\b'
  "method: '(POST|PUT|PATCH|DELETE)', path"
  "from '\./assistant-(cards|actions|answers|commands|watch)\.js'"
)

for pattern in "${COMMAND_PATTERNS[@]}"; do
  if hits=$(grep -rnE -- "$pattern" "${COMMAND_SCOPE[@]}" 2>/dev/null); then
    echo "ADR-0032 violation: a command '$pattern' found where the Assistant's model reaches:" >&2
    echo "$hits" >&2
    echo >&2
    status=1
  fi
done

if [ "$status" -ne 0 ]; then
  echo "See docs/adr/0032-the-assistant-runs-in-the-hub.md." >&2
  exit 1
fi

echo "ADR-0032 intact: nothing in ${COMMAND_SCOPE[*]} sends a command"

# ADR-0039: the one way from the model to a change. It makes only the catalog's direct
# changes, each through its route as the Operator's account (runAction); it starts no
# card's steps, sends no drafted answer, runs no command and calls no route of its own.
DIRECT_FILE=packages/hub/src/assistant-direct.ts
DIRECT_PATTERNS=(
  '\b(startCard|confirmCard|confirmActionsCard|confirmAnswerCard|confirmCommandCard|retryStep|startSession|submitText|handFiles|storeAttachment)\b'
  'registry\.send\b'
  '\bcommand\('
  "'session\.kill'"
  "'exec\.run'"
  "method: '(POST|PUT|PATCH|DELETE)'"
)

for pattern in "${DIRECT_PATTERNS[@]}"; do
  if hits=$(grep -nE -- "$pattern" "$DIRECT_FILE" 2>/dev/null); then
    echo "ADR-0039 violation: '$pattern' found in the Secretary's changes made at once:" >&2
    echo "$hits" >&2
    echo >&2
    status=1
  fi
done
if ! grep -q 'isDirect(' "$DIRECT_FILE"; then
  echo "ADR-0039 violation: $DIRECT_FILE no longer checks that each change is one made at once (isDirect)." >&2
  status=1
fi

if [ "$status" -ne 0 ]; then
  echo "See docs/adr/0039-the-secretary-does-what-the-page-does-at-once.md." >&2
  exit 1
fi

echo "ADR-0039 intact: $DIRECT_FILE makes only the direct changes"

# ADR-0024, amended by ADR-0036: a Shell runs whatever is typed into it, so the Assistant
# never gets one. It may read which Terminals a Leader has, and a confirmed card may open
# or close one outside its packages, but its packages may not attach to a Terminal, type
# into one or read what it shows.
SHELL_PATTERNS=(
  'api/v1/shell\b'
  'shells?\.(open|close|attach|input|resize|ack|detach|output|attached|detached)\b'
  '\b(attachShell|sendShell|releaseShell)\b'
)

for pattern in "${SHELL_PATTERNS[@]}"; do
  if hits=$(grep -rniE -- "$pattern" "${ASSISTANT_SCOPE[@]}" 2>/dev/null); then
    echo "ADR-0024 violation: a Shell '$pattern' found in the Assistant's packages:" >&2
    echo "$hits" >&2
    echo >&2
    status=1
  fi
done

if [ "$status" -ne 0 ]; then
  echo "See docs/adr/0024-shells-on-the-hub-page.md." >&2
  exit 1
fi

echo "ADR-0024 intact: nothing in ${ASSISTANT_SCOPE[*]} attaches to, types into or reads a Shell"
