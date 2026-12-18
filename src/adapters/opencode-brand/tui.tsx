// The HostYourAI look on OpenCode's home screen, through OpenCode's TUI plugin slots (checked against
// 1.18.31). OpenCode compiles this file itself; hyai points at it from the tui.json it writes.
//   home_logo:   the cloud mark above the name, in place of OpenCode's logo.
//   home_footer: OpenCode's own footer (folder and branch, MCP status) without OpenCode's version.
const BOLD = 1

export default {
  id: "hostyourai.brand",
  tui: async (api) => {
    const theme = () => api.theme.current
    const folder = () => {
      const dir = api.state.path.directory || process.cwd()
      const home = process.env.HOME
      const shown = home && dir.startsWith(home) ? "~" + dir.slice(home.length) : dir
      const branch = api.state.vcs?.branch
      return branch ? `${shown}:${branch}` : shown
    }
    const mcp = () => api.state.mcp()
    api.slots.register({
      // home_footer is single_winner and the lowest order wins: below the built-in footer's 100.
      order: 1,
      slots: {
        home_logo() {
          return (
            <box alignItems="center">
              <box>
                <text fg={theme().text} selectable={false}>{"  ▄████▄  "}</text>
                <text fg={theme().text} selectable={false}>▄▄██████▄▄</text>
                <text fg={theme().text} selectable={false}>▀██▄▄▄▄██▀</text>
              </box>
              <text fg={theme().primary} attributes={BOLD} selectable={false}>HostYourAI</text>
            </box>
          )
        },
        home_footer() {
          return (
            <box width="100%" paddingTop={1} paddingBottom={1} paddingLeft={2} paddingRight={2} flexDirection="row" gap={2} flexShrink={0}>
              <text fg={theme().textMuted}>{folder()}</text>
              {mcp().length > 0 && (
                <box flexDirection="row" gap={1} flexShrink={0}>
                  <text fg={mcp().some((s) => s.status === "failed") ? theme().error : theme().success}>
                    ⊙ {mcp().filter((s) => s.status === "connected").length} MCP
                  </text>
                  <text fg={theme().textMuted}>/status</text>
                </box>
              )}
            </box>
          )
        },
      },
    })
  },
}
