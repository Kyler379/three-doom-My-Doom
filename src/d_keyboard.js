// Browser-only: build player_t.cmd (ticcmd_t) from keyboard, mouse and
// gamepad state each tic. Mirrors G_BuildTiccmd in g_game.c.
//
// We expose a `buildCmd(player)` function called from D_DoomLoop's tic step,
// so cmd is written exactly once per tic (in sync with P_PlayerThink).

import { renderer, I_RegisterGraphicsShutdownHook, I_TranslateKey } from './i_video.js';
import { BT_CHANGE, BT_SPECIAL, BTS_PAUSE, BT_WEAPONSHIFT, evtype_t } from './d_event.js';
import {
  KEY_BACKSPACE,
  KEY_DOWNARROW,
  KEY_ENTER,
  KEY_EQUALS,
  KEY_ESCAPE,
  KEY_LEFTARROW,
  KEY_RIGHTARROW,
  KEY_UPARROW,
} from './doomdef.js';
import { AM_ResetControls, AM_Responder } from './am_map.js';
import { cht_HandleKey } from './m_cheat.js';
import { G_NextDisplayPlayer, G_ShouldCycleDisplayPlayer } from './g_spy_logic.js';
import {
  D_ComputeMovement,
  D_MouseStrafePressed,
  D_ResetLevelInputState,
  D_ScaleMouseDelta,
  D_ShouldCaptureGameplayPress,
  D_ShouldInterceptDemoInput,
} from './d_input_logic.js';
import * as doomstat from './doomstat.js';

// Cache cross-module references at module load — keystrokes are a hot path
// and `await import()` per event adds microtask latency. The dynamic-import
// dance is only needed at startup to break the i_video ↔ m_menu cycle.
let _mMenu = null;
import('./m_menu.js').then((m) => { _mMenu = m; });
let _fFinale = null;
import('./f_finale.js').then((f) => { _fFinale = f; });

const keys = new Set();
let mouseDX = 0;
let mouseDY = 0;
let mouseButtons = 0;
// g_game.c:262 — two-stage accelerative turning. `turnheld` accumulates the
// number of tics the user has held a turn key; the pure movement helper picks
// the slow rate for the first six, then the normal/fast rate.
let turnheld = 0;
// g_game.c:355 — forward double-click → BT_USE shortcut.
let dclicks = 0;
let dclickstate = 0;
let dclicktime = 0;
let dclicks2 = 0;
let dclickstate2 = 0;
let dclicktime2 = 0;
// g_game.c:G_Responder — KEY_PAUSE latches sendpause; G_BuildTiccmd (buildCmd)
// drains it into the next ticcmd as BT_SPECIAL|BTS_PAUSE.
let sendpause = false;

let _listenersInstalled = false;
let _unregisterShutdownHook = null;
let _listenerGeneration = 0;
function listenerIsActive(generation) {
  return _listenersInstalled === true && generation === _listenerGeneration;
}
function demoInputIsIntercepted() {
  return D_ShouldInterceptDemoInput(doomstat);
}
async function onKeyDown(e) {
      const generation = _listenerGeneration;
      // preventDefault must run SYNCHRONOUSLY during dispatch — call it before
      // any awaited dynamic imports below, otherwise the browser's default
      // (e.g. Space scrolling the page) fires first.
      if (e.code === 'Space' || e.code.startsWith('Arrow') ||
          e.code.startsWith('Key') || e.code === 'ShiftLeft' ||
          e.code === 'ControlLeft' || e.code === 'AltLeft' || e.code === 'Tab' ||
          e.code === 'Pause') {
        e.preventDefault?.();
      }
      // d_main.c:D_ProcessEvents gives M_Responder first refusal on every
      // event. Keep this synchronous and before keys.add so a menu-consumed
      // press never appears in a ticcmd (including while a netgame keeps
      // ticking). M_Responder ignores keyups; onKeyUp still clears them below.
      const doomKey = I_TranslateKey(e);
      const menuConsumed = doomKey !== 0 && (_mMenu !== null
        ? _mMenu.M_Responder({ type: evtype_t.ev_keydown, data1: doomKey, data2: 0, data3: 0 }) === true
        : doomstat.menuactive === true);
      if (D_ShouldCaptureGameplayPress(menuConsumed) !== true) {
        e.preventDefault?.();
        return;
      }
      // The event-ring G_Responder is represented directly by these browser
      // handlers. Preserve its F12 spy branch before attract/demo interception
      // and before the key can enter gamekeydown.
      if (G_ShouldCycleDisplayPlayer(
        doomstat.gamestate,
        evtype_t.ev_keydown,
        doomKey,
        doomstat.singledemo,
        doomstat.deathmatch,
      )) {
        doomstat.set_displayplayer(G_NextDisplayPlayer(
          doomstat.displayplayer,
          doomstat.consoleplayer,
          doomstat.playeringame,
        ));
        e.preventDefault?.();
        return;
      }
      // During any demo state, or on an attract page, button presses open the
      // menu and never enter gamekeydown. This precedes state responders in
      // g_game.c and therefore also covers demo intermissions/finales.
      // keypress opens the main menu so the user doesn't have to know which
      // key to press. Esc keeps the menu closed in that state.
      if (doomstat.menuactive !== true &&
          demoInputIsIntercepted()) {
        if (e.code !== 'Escape' && _mMenu !== null) _mMenu.M_StartControlPanel();
        e.preventDefault?.();
        return;
      }
      // g_game.c:G_Responder gives F_Responder precedence over gamekeydown
      // and KEY_PAUSE. During MAP30's cast it consumes every keydown to enter
      // (or remain in) the actor's death sequence.
      if (doomstat.gamestate === 2 /*GS_FINALE*/ && doomstat.menuactive !== true) {
        const finale = _fFinale ?? await import('./f_finale.js');
        _fFinale = finale;
        if (listenerIsActive(generation) !== true) return;
        if (finale.F_Responder({ type: evtype_t.ev_keydown, data1: doomKey, data2: 0, data3: 0 })) {
          e.preventDefault?.();
          return;
        }
      }
      const wasHeld = keys.has(e.code);
      keys.add(e.code);
      // g_game.c:G_Responder handles KEY_PAUSE without a gamestate guard once
      // attract/demo input has been intercepted above. The next complete
      // ticcmd carries BT_SPECIAL|BTS_PAUSE in levels, intermissions, or
      // finales, and G_CheckSpecialButtons drains it before the state ticker.
      if (e.code === 'Pause') {
        sendpause = true;
        return;
      }
      // Intermission input is polled from complete ticcmds by WI_Ticker.
      // M_Responder already had first refusal above (so Escape/F11 still work);
      // swallow the remaining direct handlers to keep letters and arrows out
      // of automap/cheats while retaining their held-key state for buildCmd.
      if (doomstat.gamestate === 1 /*GS_INTERMISSION*/) {
        e.preventDefault?.();
        return;
      }
      // Non-cast finales sample complete ticcmds, but must not route the same
      // DOM keydown into automap, cheats, or direct weapon handlers. Escape
      // was already offered to the global menu responder above.
      if (doomstat.gamestate === 2 /*GS_FINALE*/ && doomstat.menuactive !== true) {
        if (e.code !== 'Escape') {
          e.preventDefault?.();
          return;
        }
      }
      // st_stuff.c's cheat sequencer runs before AM_Responder. Every letter
      // must reach it, including F/M/C that automap may also consume.
      if (e.code.startsWith('Key')) {
        const ch = e.code.charAt(3).toLowerCase().charCodeAt(0);
        cht_HandleKey(ch);
      } else if (e.code.startsWith('Digit')) {
        // Vanilla ST_Responder feeds digits too (e.g. IDMUS parameters).
        const digCh = e.code.slice(5).charCodeAt(0); // '0'..'9'
        cht_HandleKey(digCh);
      }

      // st_stuff.c's cheat responder above precedes AM_Responder, which in
      // turn precedes gamekeydown. Offer every level key to the automap so its
      // arrow ownership can depend on follow mode and held controls receive
      // matching keyups. Browser Equal/NumpadAdd both represent Doom's '='.
      if (doomstat.gamestate === 0 /*GS_LEVEL*/) {
        const mapKey = (e.code === 'Equal' || e.code === 'NumpadAdd')
          ? KEY_EQUALS
          : doomKey;
        if (AM_Responder({ type: evtype_t.ev_keydown, data1: mapKey }) === true) {
          // A newly captured automap press never reaches gamekeydown. An
          // auto-repeat of a key that previously filtered through must leave
          // that older held gameplay state intact until the real keyup.
          if (wasHeld !== true) keys.delete(e.code);
          e.preventDefault?.();
          return;
        }
      }
}

// Vanilla lets keyups fall through M_Responder to G_Responder. Always clear a
// release, even while the menu is active, so pre-menu movement cannot stick in
// a live netgame.
function onKeyUp(e) {
  if (doomstat.gamestate === 0 /*GS_LEVEL*/) {
    const doomKey = I_TranslateKey(e);
    const mapKey = (e.code === 'Equal' || e.code === 'NumpadAdd')
      ? KEY_EQUALS
      : doomKey;
    AM_Responder({ type: evtype_t.ev_keyup, data1: mapKey });
  }
  keys.delete(e.code);
}

function onMouseDown(e) {
    // g_game.c's demo interception consumes mouse-button presses before they
    // can alter gameplay state. i_video opens the menu on this same mousedown
    // so middle/right buttons work as well as the primary button.
    if (demoInputIsIntercepted()) {
      e.preventDefault?.();
      return;
    }
    // i_video owns the actual menu tap on the later click event. Its
    // M_HandleTap path consumes every tap while the menu is active, so mirror
    // D_ProcessEvents precedence here before mutating gameplay button state or
    // asking the browser to recapture the pointer.
    const menuConsumed = doomstat.menuactive === true;
    if (D_ShouldCaptureGameplayPress(menuConsumed) !== true) {
      e.preventDefault?.();
      return;
    }
    mouseButtons |= (1 << e.button);
    // Recapture pointer lock only during interactive play. Demo playback
    // shouldn't grab the cursor — the user might want to click out.
    if (doomstat.gamestate === 2 /*GS_FINALE*/) {
      // Mouse attack remains visible to the per-tic finale command sampler;
      // cast death input is keyboard-only in f_finale.c.
      e.preventDefault?.();
      return;
    }
    if (doomstat.gamestate === 0 /*GS_LEVEL*/ && !doomstat.demoplayback &&
        renderer !== null && document.pointerLockElement !== renderer.domElement) {
      renderer.domElement.requestPointerLock?.();
    }
}

function onMouseUp(e) { mouseButtons &= ~(1 << e.button); }

function onMouseMove(e) {
    // Attract/demo interception applies only to ev_mouse events whose button
    // mask is nonzero.  Zero-button motion still updates the local axes; the
    // tic loop drains those axes before replacing the command from the demo.
    const demoButtonPress = demoInputIsIntercepted() === true && (e.buttons | 0) !== 0;
    if (doomstat.menuactive !== true && demoButtonPress !== true &&
        renderer !== null && document.pointerLockElement === renderer.domElement) {
      // g_game.c:G_Responder applies sensitivity before G_BuildTiccmd consumes
      // the axes. Preserve that per-event truncation while accumulating the
      // browser's pointer-lock movement events until the next 35 Hz tic.
      mouseDX += D_ScaleMouseDelta(e.movementX, doomstat.mouseSensitivity);
      mouseDY += D_ScaleMouseDelta(-e.movementY, doomstat.mouseSensitivity);
    }
}

function resetLevelInput() {
  const state = D_ResetLevelInputState({
    keys,
    mouseDX,
    mouseDY,
    mouseButtons,
    sendpause,
  });
  mouseDX = state.mouseDX;
  mouseDY = state.mouseDY;
  mouseButtons = state.mouseButtons;
  sendpause = state.sendpause;
}

// Browsers do not guarantee matching keyup/mouseup events after focus leaves
// the page. Drop every transient command input at that ownership boundary so
// a held movement, attack, or accumulated pointer delta cannot stick when the
// player returns. Reset the gesture counters as well: unlike a level load,
// focus loss must not join clicks or turn acceleration across tabs.
function resetFocusInput() {
  // A finale keydown may currently be suspended on its first dynamic import.
  // Advancing the generation prevents that continuation from adding its key
  // after this reset; newly dispatched events capture the new generation.
  _listenerGeneration++;
  resetLevelInput();
  AM_ResetControls();
  turnheld = 0;
  dclicks = 0;
  dclickstate = 0;
  dclicktime = 0;
  dclicks2 = 0;
  dclickstate2 = 0;
  dclicktime2 = 0;
}

function onWindowBlur() { resetFocusInput(); }
function onVisibilityChange() {
  if (document.visibilityState === 'hidden') resetFocusInput();
}

function installListeners() {
  if (_listenersInstalled) return;
  _listenersInstalled = true;
  _listenerGeneration++;
  document.addEventListener('keydown', onKeyDown);
  document.addEventListener('keyup', onKeyUp);
  document.addEventListener('mousedown', onMouseDown);
  document.addEventListener('mouseup', onMouseUp);
  document.addEventListener('mousemove', onMouseMove);
  window.addEventListener('blur', onWindowBlur);
  document.addEventListener('visibilitychange', onVisibilityChange);
  _unregisterShutdownHook = I_RegisterGraphicsShutdownHook(shutdownListeners);
}

function shutdownListeners() {
  _listenerGeneration++;
  if (_listenersInstalled === true) {
    document.removeEventListener('keydown', onKeyDown);
    document.removeEventListener('keyup', onKeyUp);
    document.removeEventListener('mousedown', onMouseDown);
    document.removeEventListener('mouseup', onMouseUp);
    document.removeEventListener('mousemove', onMouseMove);
    window.removeEventListener('blur', onWindowBlur);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    _listenersInstalled = false;
  }
  if (_unregisterShutdownHook !== null) {
    const unregister = _unregisterShutdownHook;
    _unregisterShutdownHook = null;
    unregister();
  }
  keys.clear();
  mouseDX = 0;
  mouseDY = 0;
  mouseButtons = 0;
  turnheld = 0;
  dclicks = 0;
  dclickstate = 0;
  dclicktime = 0;
  dclicks2 = 0;
  dclickstate2 = 0;
  dclicktime2 = 0;
  sendpause = false;
  padPrevHeld = false;
  padNextHeld = false;
  padMenuHeld.clear();
  padDirectionTics.fill(0);
  padUseBlocked = false;
}

// Called when a level starts — captures the mouse for look-around. Falls back
// silently if the browser refuses (e.g. requires a user gesture in some flows).
export function D_AcquirePointerLock() {
  try { renderer?.domElement.requestPointerLock?.(); } catch { /* ignore */ }
}

// Web Gamepad API. There are no per-button events, so buildCmd polls once per
// tic. Indices follow the W3C "standard" mapping; other layouts are ignored
// because their trigger and stick axis numbers vary by device.
const PAD_STICK_DEADZONE = 0.18;
const PAD_TRIGGER_THRESHOLD = 0.3;
// Full stick deflection matches the keyboard's run speeds and fast turn.
const PAD_FORWARD_MAX = 50;
const PAD_SIDE_MAX = 40;
const PAD_TURN_MAX = 1280;
const PAD_BUTTON_A = 0;   // A / Cross
const PAD_BUTTON_LB = 4;  // LB / L1
const PAD_BUTTON_RB = 5;  // RB / R1
// Bumper state from the previous tic, for press-edge detection.
let padPrevHeld = false;
let padNextHeld = false;
const PAD_BUTTON_RT = 7;  // RT / R2

// Menu buttons, by standard-mapping position. On a Switch controller 1 is the
// button labelled A, 0 is B and 2 is Y. Swap these lists to taste.
const PAD_MENU_CONFIRM = [1];
const PAD_MENU_BACK = [0, 2];
const PAD_MENU_TOGGLE = [8, 9]; // - / Select and + / Start
// D-pad button, stick axis, stick sign, Doom key.
const PAD_MENU_DIRECTIONS = [
  { button: 12, axis: 1, sign: -1, key: KEY_UPARROW },
  { button: 13, axis: 1, sign: 1, key: KEY_DOWNARROW },
  { button: 14, axis: 0, sign: -1, key: KEY_LEFTARROW },
  { button: 15, axis: 0, sign: 1, key: KEY_RIGHTARROW },
];
const PAD_MENU_STICK_THRESHOLD = 0.5;
const PAD_REPEAT_DELAY = 12; // tics (35 per second) before a held direction repeats
const PAD_REPEAT_RATE = 5;   // tics between repeats
const padMenuHeld = new Set();          // buttons held on the previous tic
const padDirectionTics = [0, 0, 0, 0];  // -1 means: wait for release
let padUseBlocked = false;              // A held over from a menu or title screen

// Radial deadzone, rescaled so movement starts from zero at its edge.
function readStick(x = 0, y = 0) {
  const length = Math.hypot(x, y);
  if (!(length > PAD_STICK_DEADZONE)) return { x: 0, y: 0 };
  const scale = Math.min(1, (length - PAD_STICK_DEADZONE) / (1 - PAD_STICK_DEADZONE)) / length;
  return { x: x * scale, y: y * scale };
}

function findGamepad() {
  try {
    for (const pad of globalThis.navigator?.getGamepads?.() ?? []) {
      if (pad && pad.connected && pad.mapping === 'standard') return pad;
    }
  } catch { /* blocked by permissions policy */ }
  return null;
}

// Cycle order, as weapontype_t values: chainsaw, fist, pistol, shotgun, super
// shotgun, chaingun, rocket launcher, plasma rifle, BFG. RB goes forward
// through it and LB backward. The chainsaw shares the fist's slot.
const PAD_WEAPON_ORDER = [7, 0, 1, 2, 8, 3, 4, 5, 6];

// The weapon P_PlayerThink would select for a BT_CHANGE slot.
function resolveWeaponSlot(player, slot) {
  if (slot === 0 && player.weaponowned[7] &&
      !(player.readyweapon === 7 && player.powers[1] !== 0)) {
    return 7; // chainsaw takes the fist's slot unless berserk
  }
  if (slot === 2 && doomstat.gamemode === 2 /*commercial*/ &&
      player.weaponowned[8] && player.readyweapon !== 8) {
    return 8; // super shotgun
  }
  return slot;
}

// A BT_CHANGE command can't ask for the shotgun or a berserk fist when the game
// would redirect it, so those two are set on the player directly. Not while
// recording a demo or in a netgame, where every change must be in the ticcmd.
function canSetWeaponDirectly(player, weapon) {
  if (doomstat.demorecording || doomstat.netgame || doomstat.paused ||
      player.playerstate !== 0 /*PST_LIVE*/) {
    return false;
  }
  return weapon === 2 || (weapon === 0 && player.powers[1] !== 0 /*berserk*/);
}

// Returns the previous (-1) or next (+1) usable weapon as { weapon, slot,
// direct }, or null if there is nothing to switch to.
function cycleWeapon(player, direction) {
  // Count from the weapon being raised, so quick taps keep advancing.
  const current = player.pendingweapon === 10 /*wp_nochange*/
    ? player.readyweapon
    : player.pendingweapon;
  const start = PAD_WEAPON_ORDER.indexOf(current);
  if (start < 0) return null;
  const count = PAD_WEAPON_ORDER.length;
  for (let step = 1; step < count; step++) {
    const weapon = PAD_WEAPON_ORDER[(start + direction * step + count) % count];
    if (!player.weaponowned[weapon]) continue;
    // The shareware game refuses plasma and BFG, even when cheated in.
    if (doomstat.gamemode === 0 /*shareware*/ && (weapon === 5 || weapon === 6)) continue;
    const slot = weapon === 8 ? 2 : weapon;
    if (resolveWeaponSlot(player, slot) === weapon) return { weapon, slot, direct: false };
    if (canSetWeaponDirectly(player, weapon)) return { weapon, slot, direct: true };
  }
  return null;
}

function sendMenuKey(key) {
  return _mMenu.M_Responder({ type: evtype_t.ev_keydown, data1: key, data2: 0, data3: 0 }) === true;
}

// Turns gamepad presses into menu key events. Runs every tic, on every screen.
function pollGamepadMenu() {
  const pad = findGamepad();
  const menuOpen = doomstat.menuactive === true;
  const held = (index) => pad?.buttons[index]?.pressed === true;

  // Edge state is tracked for all buttons even when nothing is done with them,
  // so a button already held when the menu opens is not a new press.
  const tapped = (indices) => {
    let result = false;
    for (const index of indices) {
      if (!held(index)) {
        padMenuHeld.delete(index);
      } else if (!padMenuHeld.has(index)) {
        padMenuHeld.add(index);
        result = true;
      }
    }
    return result;
  };
  const toggle = tapped(PAD_MENU_TOGGLE);
  const confirm = tapped(PAD_MENU_CONFIRM);
  const back = tapped(PAD_MENU_BACK);

  // Don't let the A press that was made on a menu also open a door.
  if (!held(PAD_BUTTON_A)) padUseBlocked = false;
  else if (menuOpen || demoInputIsIntercepted()) padUseBlocked = true;

  // One stick direction at a time, so a sloppy diagonal doesn't send two keys.
  const x = pad?.axes[0] ?? 0;
  const y = pad?.axes[1] ?? 0;
  const dominantAxis = Math.abs(x) > Math.abs(y) ? 0 : 1;
  let direction = null;
  PAD_MENU_DIRECTIONS.forEach((entry, i) => {
    const stick = entry.axis === dominantAxis &&
      (entry.axis === 0 ? x : y) * entry.sign > PAD_MENU_STICK_THRESHOLD;
    if (!held(entry.button) && !stick) {
      padDirectionTics[i] = 0;
    } else if (!menuOpen) {
      padDirectionTics[i] = -1;
    } else if (padDirectionTics[i] >= 0) {
      const tics = padDirectionTics[i]++;
      if (tics === 0 ||
          (tics >= PAD_REPEAT_DELAY && (tics - PAD_REPEAT_DELAY) % PAD_REPEAT_RATE === 0)) {
        direction = entry.key;
      }
    }
  });

  if (_mMenu === null || globalThis.document?.hasFocus?.() === false) return;

  if (toggle) {
    // On the title screen and during demos, open the panel directly.
    if (!menuOpen && demoInputIsIntercepted()) _mMenu.M_StartControlPanel();
    else sendMenuKey(KEY_ESCAPE);
  } else if (!menuOpen) {
    return;
  } else if (confirm) {
    // Yes/no prompts ignore Enter and need a 'y'.
    if (!sendMenuKey(KEY_ENTER)) sendMenuKey('y'.charCodeAt(0));
  } else if (back) {
    // Prompts ignore Backspace; Escape answers them with "no".
    if (!sendMenuKey(KEY_BACKSPACE)) sendMenuKey(KEY_ESCAPE);
  } else if (direction !== null) {
    sendMenuKey(direction);
  }
}

// Returns this tic's gamepad contribution, or neutral input when there is no
// pad, the page is unfocused, or the menu / attract demo owns input.
function pollGamepad() {
  const input = { forward: 0, side: 0, turn: 0, attack: false, use: false, cycle: 0 };
  const pad = findGamepad();
  // Track the bumpers even while input is ignored, so one held through a menu
  // does not count as a new press when the menu closes.
  const prevHeld = pad?.buttons[PAD_BUTTON_LB]?.pressed === true;
  const nextHeld = pad?.buttons[PAD_BUTTON_RB]?.pressed === true;
  const prevTapped = prevHeld && !padPrevHeld;
  const nextTapped = nextHeld && !padNextHeld;
  padPrevHeld = prevHeld;
  padNextHeld = nextHeld;
  if (doomstat.menuactive === true || demoInputIsIntercepted() === true ||
      globalThis.document?.hasFocus?.() === false) {
    return input;
  }
  if (pad === null) return input;
  input.cycle = Number(nextTapped) - Number(prevTapped);

  const left = readStick(pad.axes[0], pad.axes[1]);
  const right = readStick(pad.axes[2], pad.axes[3]);
  input.forward = Math.round(-left.y * PAD_FORWARD_MAX); // stick up is negative
  input.side = Math.round(left.x * PAD_SIDE_MAX);
  // Squared response for fine aim. Positive angleturn turns left.
  input.turn = Math.round(-right.x * Math.abs(right.x) * PAD_TURN_MAX);

  const trigger = pad.buttons[PAD_BUTTON_RT];
  input.attack = trigger !== undefined && trigger.value > PAD_TRIGGER_THRESHOLD;
  input.use = pad.buttons[PAD_BUTTON_A]?.pressed === true && !padUseBlocked;
  return input;
}

function clampAxis(value, max) {
  return Math.max(-max, Math.min(max, value));
}

export const D_KeyboardInput = {
  init(_player) { installListeners(); },
  installEarly() { installListeners(); },
  resetForLevel() { resetLevelInput(); },
  shutdown() { shutdownListeners(); },
  isPressed(code) { return keys.has(code); },

  // Build the ticcmd from current input. Called once per 35Hz tic.
  // Mirrors g_game.c::G_BuildTiccmd using vanilla's movement tables:
  //   forwardmove[2] = { 25, 50 }
  //   sidemove[2]    = { 24, 40 }
  //   angleturn[3]   = { 640, 1280, 320 }   // [normal, fast, slow]
  buildCmd(player) {
    const cmd = player.cmd;
    cmd.forwardmove = 0;
    cmd.sidemove    = 0;
    cmd.angleturn   = 0;
    cmd.buttons     = 0;
    // g_game.c:328 — vanilla pulls a queued chat character every tic. We
    // don't ship chat, but match the byte layout so demos record/play with
    // a deterministic chatchar slot.
    cmd.chatchar    = 0;
    // g_game.c:175 — vanilla movement tables.
    //   forwardmove[2] = { 25, 50 }
    //   sidemove[2]    = { 24, 40 }
    //   angleturn[3]   = { 640, 1280, 320 }  // [normal, fast, slow]
    const fast = keys.has('ShiftLeft') || keys.has('ShiftRight');
    // g_game.c:262 — accumulative turnheld. Slow turn only for the first
    // SLOWTURNTICS tics of the press, then accelerate.
    const turning = keys.has('ArrowLeft') || keys.has('ArrowRight');
    if (turning === true) turnheld++;
    else                  turnheld = 0;
    const mouseStrafe = D_MouseStrafePressed(mouseButtons);
    const strafe = keys.has('AltLeft') || keys.has('AltRight') || mouseStrafe;
    const movement = D_ComputeMovement({
      fast,
      forward: keys.has('KeyW') || keys.has('ArrowUp'),
      backward: keys.has('KeyS') || keys.has('ArrowDown'),
      strafeRight: keys.has('KeyD') || keys.has('Period'),
      strafeLeft: keys.has('KeyA') || keys.has('Comma'),
      turnRight: keys.has('ArrowRight'),
      turnLeft: keys.has('ArrowLeft'),
      strafe,
      mouseForward: (mouseButtons & 4) !== 0,
      mouseX: mouseDX,
      mouseY: mouseDY,
    }, turnheld);
    cmd.forwardmove = movement.forwardmove;
    cmd.sidemove = movement.sidemove;
    cmd.angleturn = movement.angleturn;
    mouseDX = mouseDY = 0;

    // Menu input first: if it opens the menu, gameplay input below is ignored.
    pollGamepadMenu();

    // Gamepad sticks add to keyboard/mouse, within vanilla's movement limit.
    const pad = pollGamepad();
    cmd.forwardmove = clampAxis(cmd.forwardmove + pad.forward, PAD_FORWARD_MAX);
    cmd.sidemove = clampAxis(cmd.sidemove + pad.side, PAD_FORWARD_MAX);
    // angleturn is a signed short, so narrow the sum the same way.
    cmd.angleturn = ((cmd.angleturn + pad.turn) << 16) >> 16;

    // Buttons.
    const attack = (mouseButtons & 1) !== 0 || keys.has('ControlLeft') || keys.has('ControlRight') ||
      pad.attack;
    const use    = keys.has('Space') || pad.use;
    if (attack === true) cmd.buttons |= 1; // BT_ATTACK
    if (use === true) {
      cmd.buttons |= 2; // BT_USE
      dclicks = 0;       // pressing Use cancels any pending forward dclick
    }

    // g_game.c:340 — weapon changes are part of the ticcmd (and therefore
    // demo/net data), not an immediate pendingweapon side effect.
    for (let slot = 1; slot <= 8; slot++) {
      if (!keys.has(`Digit${slot}`)) continue;
      cmd.buttons |= BT_CHANGE | ((slot - 1) << BT_WEAPONSHIFT);
      break;
    }

    // Gamepad bumpers. Number keys win if both are used on the same tic. Only
    // in a level: elsewhere any button can skip a screen.
    if (pad.cycle !== 0 && (cmd.buttons & BT_CHANGE) === 0 &&
        doomstat.gamestate === 0 /*GS_LEVEL*/) {
      // `player` only holds the command, so read the inventory from doomstat.
      const owner = doomstat.players[doomstat.consoleplayer];
      const next = owner ? cycleWeapon(owner, pad.cycle) : null;
      if (next !== null && next.direct) {
        if (next.weapon !== owner.readyweapon) owner.pendingweapon = next.weapon;
      } else if (next !== null) {
        cmd.buttons |= BT_CHANGE | (next.slot << BT_WEAPONSHIFT);
      }
    }

    // g_game.c:354 — double-clicking the forward mouse button within 20 tics
    // latches BT_USE. Lets you door-bump without leaving the mouse.
    const forwardDC = (mouseButtons & 4) !== 0; // right-mouse here = forward
    if (forwardDC !== (dclickstate !== 0) && dclicktime > 1) {
      dclickstate = forwardDC ? 1 : 0;
      if (dclickstate === 1) dclicks++;
      if (dclicks === 2) { cmd.buttons |= 2 /*BT_USE*/; dclicks = 0; }
      else dclicktime = 0;
    } else {
      dclicktime++;
      if (dclicktime > 20) { dclicks = 0; dclickstate = 0; }
    }
    // Middle-mouse strafe double-click uses the original second BT_USE state
    // machine. Keyboard Alt changes movement mode but contributes no click.
    if (mouseStrafe !== (dclickstate2 !== 0) && dclicktime2 > 1) {
      dclickstate2 = mouseStrafe ? 1 : 0;
      if (dclickstate2 === 1) dclicks2++;
      if (dclicks2 === 2) { cmd.buttons |= 2 /*BT_USE*/; dclicks2 = 0; }
      else dclicktime2 = 0;
    } else {
      dclicktime2++;
      if (dclicktime2 > 20) { dclicks2 = 0; dclickstate2 = 0; }
    }

    // g_game.c:430 — a queued pause overrides all other buttons this tic.
    if (sendpause === true) {
      sendpause = false;
      cmd.buttons = BT_SPECIAL | BTS_PAUSE;
    }
  },
};
