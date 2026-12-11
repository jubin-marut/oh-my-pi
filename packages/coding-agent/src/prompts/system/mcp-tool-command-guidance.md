## MCP Tool Commands

{% if tools %}
Run each as a command directly with the bash tool: `<tool-name> <positional> [--flag value]`. Like normal tool arguments, `<...>` marks placeholders: substitute paths and text rather than emitting them literally. Pass long text as a `@/tmp/file` argument (or the command's file flag), not by ad-hoc shell quoting. Do not wrap `<tool-name>` in `bash -c`: the command invokes its MCP tool only directly.
{% if hasCatalogOnlyTools %}
Commands with a summary: run `<command> --help` before first use.
{% endif %}
{% for tool in tools %}
- {{ tool.mcpToolName }} → `{{ tool.path }}`{% if tool.summary %} — {{ tool.summary }}{% endif %}
{% endfor %}
{% endif %}
{% if hasOmittedTools %}
Additional mounted MCP tools omitted: prompt bounded. Further tools are mounted under their `mcp__<server>__<tool-name>` command names.
{% endif %}
