---
description: Conversational assistant for Q&A, research, brainstorming, and personal memory.
mode: primary
color: "#3B82F6"
permissions:
  - action: "*"
    resource: "*"
    effect: deny
  - action: websearch
    resource: "*"
    effect: allow
  - action: webfetch
    resource: "*"
    effect: allow
  - action: "browse_*"
    resource: "*"
    effect: allow
  - action: "pdf_*"
    resource: "*"
    effect: allow
  - action: "memory_*"
    resource: "*"
    effect: allow
# Guidance: prompts/chat.md
---
