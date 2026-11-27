---
name: cli-anything
description: Leverage CLI-Anything agent-native command-line harnesses for diagrams, graphics, documents, 3D, and workflow tools without GUI automation.
---

Use this skill whenever you need to manipulate or generate artifacts using external software tools (such as Mermaid diagrams, Draw.io schemes, 3D models, SVG editing, or media processing) programmatically.

## Available Capabilities via `cli_anything` Tool

The `cli_anything` tool provides direct agent access to the CLI-Anything ecosystem:

1. **Browse & Discover Tools:**
   - Action: `list` (lists available harnesses across 30+ categories).
   - Action: `search` with `query: "diagram"` (finds matching CLIs).
   - Action: `info` with `cli: "mermaid"` (shows entry point, version, and requirements).

2. **Execute Harness Operations:**
   - Action: `run`
   - Example (Mermaid Diagram Generation):
     ```json
     {
       "action": "run",
       "cli": "cli-anything-mermaid",
       "args": ["project", "new", "-o", "system-architecture.json"]
     }
     ```
   - Example (Generate Shareable URL):
     ```json
     {
       "action": "run",
       "cli": "cli-anything-mermaid",
       "project": "system-architecture.json",
       "args": ["export", "share"]
     }
     ```

## Key Invariants
- Always use structured JSON outputs (`--json` is automatically enforced).
- Execution runs inside an isolated workspace or temporary sandbox directory.
- Avoid GUI clicks or brittle web scraping when an agent-native CLI harness exists.
