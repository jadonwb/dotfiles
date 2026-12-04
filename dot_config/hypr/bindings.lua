-- Add a new binding.
-- o.bind("SUPER + SHIFT + R", "SSH", "alacritty -e ssh your-server")

-- Replace an existing binding with o.rebind, which unbinds the old one first.
-- This example changes SUPER+SPACE from the launcher to the Omarchy root menu.
-- o.rebind("SUPER + SPACE", "Omarchy menu", "omarchy-menu toggle root")

-- Disable a default binding without replacing it.
-- hl.unbind("SUPER + SHIFT + B")

-- Logitech MX Keys examples:
-- o.bind("SUPER + SHIFT + S", nil, "omarchy-capture-screenshot")
-- o.bind("SUPER + H", nil, "voxtype record toggle")
-- o.bind("SUPER + PERIOD", nil, "omarchy-shell shell toggle omarchy.emojis")

local machine = require("hypr.host")
local window_toggle = require("hypr.window-toggle")

-- Tuck the focused window away from any workspace, and open the list of what
-- is hidden. The helper records workspace, floating state, and geometry.
local minimized = (os.getenv("HOME") or "") .. "/.config/omarchy/plugins/jadon.minimized/bin/omarchy-minimized"

o.rebind("SUPER + M", "Minimized windows", { panel = "jadon.minimized" })
o.rebind("SUPER + ALT + M", "Minimize window", minimized .. " minimize")

o.rebind("SUPER + RETURN", "Terminal", { launch = "wezterm --config enable_tab_bar=false start --always-new-process" })
o.rebind("SUPER + ALT + RETURN", "Persistent Terminal", function()
  local command = "wezterm start --always-new-process --domain $(hostname)"

  if not o.shell_succeeds([[pgrep -u "$(id -u)" -f '(^|/)wezterm-mux-server( |$)']]) then
    command = command .. " --attach"
  end

  hl.exec_cmd(o.launch(command))
end)

o.rebind("SUPER + SHIFT + X", "Force Kill", [[notify-send 'click window to kill' && hyprctl kill]])

-- Dismiss the newest notification. The stock binding runs notifications.act,
-- which clicks a card that offers an action, so a crash toast could launch an
-- agent from the keyboard.
o.rebind("SUPER + comma", "Dismiss last notification", { ipc = "notifications.dismissOne" })

o.bind("SUPER + PERIOD", "Passwords", "1password")

o.bind("SUPER + E", "Toggle Files", (require("hypr.folio-drawer")))

o.rebind(
  "SUPER + Q",
  "Toggle calculator",
  window_toggle.new({
    class = "org.gnome.Calculator",
    special = "special:calculator",
    launch = "gnome-calculator",
  })
)

-- Hex's Annotate key is registered with the global-shortcuts portal, but
-- Hyprland doesn't bind portal shortcuts to keys, so give F9 a real binding.
if o.cmd_present("hex") then
  o.bind("F9", "Annotate", "hex annotate toggle")
end

-- Disable Omarchy's default Right Alt push-to-talk dictation keymap (defined
-- in /usr/share/omarchy/default/hypr/bindings/dictation.lua), keeping ALT + SPACE.
if o.dictation_installed() then
  hl.unbind("ALT + Alt_R")
  if require("default.hypr.keyboard").altgr() then
    hl.unbind("ISO_Level3_Shift")
  end
end
