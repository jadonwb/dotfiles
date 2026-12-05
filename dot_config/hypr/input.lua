-- Keep only your personal input overrides here. Uncommented settings below
-- replace Omarchy's defaults.

-- Keyboard layout and options.
-- See https://wiki.hypr.land/Configuring/Basics/Variables/#input
hl.config({
  input = {
    -- Use multiple keyboard layouts and switch between them with Left Alt + Right Alt.
    -- kb_layout = "us,dk,eu",
    kb_options = "compose:caps,shift:both_capslock_cancel,grp:alts_toggle",

    -- Use a specific keyboard variant if needed (e.g. intl for international keyboards).
    -- kb_variant = "intl",

    -- Change speed of keyboard repeat.
    repeat_rate = 60,
    repeat_delay = 300,

    -- Start with numlock on by default.
    -- numlock_by_default = true,

    -- Increase sensitivity for mouse/trackpad (default: 0).
    sensitivity = 0.6,

    -- Turn off mouse acceleration (default: adaptive).
    -- accel_profile = "flat",

    touchpad = {
      -- Use natural (inverse) scrolling.
      natural_scroll = true,

      -- Use two-finger clicks for right-click instead of lower-right corner.
      clickfinger_behavior = true,

      -- Control the speed of your scrolling.
      scroll_factor = 0.3,

      -- Enable the touchpad while typing.
      disable_while_typing = false,

      -- Left-click-and-drag with three fingers.
      -- drag_3fg = 1,
    },
  },
})

-- App-specific touchpad scroll speeds.
-- o.window("(Alacritty|kitty|foot)", { scroll_touchpad = 1.5 })
-- o.window("com.mitchellh.ghostty", { scroll_touchpad = 0.2 })
o.window("little-arms", { scroll_touchpad = 2.0 })

-- Enable touchpad gestures for changing workspaces.
-- See https://wiki.hypr.land/Configuring/Advanced-and-Cool/Gestures/

-- Replace this with the same animation as the keybind workspace switch
-- hl.gesture({ fingers = 3, direction = "horizontal", action = "workspace" })

-- Focus the nearest workspace in `direction` that has windows. `direction` is
-- +1 for the next workspace and -1 for the previous one.
local function focus_nonempty_in_direction(direction)
  local current = hl.get_active_workspace()
  if current == nil or current.id == nil then
    return
  end

  local target = nil
  for _, workspace in ipairs(hl.get_workspaces()) do
    if
        workspace.id ~= nil
        and not workspace.is_empty
        and not workspace.special
        and workspace.monitor == current.monitor
    then
      local delta = workspace.id - current.id
      if delta * direction > 0 and (target == nil or math.abs(delta) < math.abs(target.id - current.id)) then
        target = workspace
      end
    end
  end

  if target ~= nil then
    hl.dispatch(hl.dsp.focus({ workspace = target }))
  end
end

hl.gesture({
  fingers = 4,
  direction = "left",
  action = function()
    local ws = hl.get_active_workspace()
    if ws == nil then
      return
    end

    -- Don't advance past the first empty workspace.
    if #ws:get_windows() == 0 then
      return
    end

    hl.dispatch(hl.dsp.focus({ workspace = "+1" }))
  end,
})

hl.gesture({
  fingers = 4,
  direction = "right",
  action = function()
    local ws = hl.get_active_workspace()
    if ws == nil then
      return
    end

    -- On an empty workspace, go to the nearest workspace with windows instead
    -- of stepping through every empty one.
    if ws.is_empty then
      focus_nonempty_in_direction(-1)
      return
    end

    hl.dispatch(hl.dsp.focus({ workspace = "-1" }))
  end,
})

-- Enable touchpad gestures for moving focus (helpful on scrolling layout).
hl.gesture({
  fingers = 3,
  direction = "right",
  action = function()
    hl.dispatch(hl.dsp.focus({ direction = "l" }))
  end,
})
hl.gesture({
  fingers = 3,
  direction = "left",
  action = function()
    hl.dispatch(hl.dsp.focus({ direction = "r" }))
  end,
})
