/**
 * Hangar console entry. Boot order: theme, sign-in (`sign-in.js`: a one-time
 * `#x=` code from a boot link, this tab's session, this browser's own key, or
 * the sign-in screen), then the shell, the router, the version footer.
 * Booting is guarded on `document` existing so the module can be imported by
 * tests.
 *
 * This module holds boot, the one document key listener, the overlays (the
 * command menu and the bindings sheet) and the navigator that draws each
 * route. The shell (`shell.js`) draws the chrome and every page's frame; the
 * screens themselves load when first opened, through the tables in
 * `destinations.js` and `sections/*.js`. Nothing here imports a screen other
 * than the sign-in screen, which has to be ready before anything else is.
 */

import { ApiError, onUnauthorized } from "./api.js";
import { onAsk, onSomebodyElse, personNow, readAssistant, refOfPage } from "./assistant/ask.js";
import { clear, el } from "./dom.js";
import { bindingSheet, globalKey, inboxOn, initialKeyState, keyShape } from "./keys.js";
import { createNavigator } from "./navigation.js";
import { notifications } from "./notify.js";
import { openOmnibox } from "./omnibox.js";
import { createPersonWatch } from "./person-watch.js";
import { applyPrefs, applyTheme, readPrefs, readTheme } from "./prefs.js";
import { parseRoute, startRouter, withoutInspect } from "./router.js";
import {
  afterRoute,
  drawNav,
  guardedImport,
  loadNavCounts,
  markReady,
  mountRoute,
  renderError,
  renderRoute,
  renderShell,
} from "./shell.js";
import * as signIn from "./sign-in.js";
import { onReachChange } from "./ui/connectivity.js";
import { openDialog } from "./ui/dialog.js";
import { somebodySignedIn } from "./ui/draft.js";
import { installLive } from "./ui/live.js";
import { dismissTooltip, installTooltips } from "./ui/tooltip.js";
import {
  SESSION_ENDED,
  openSignInDialog,
  renderJoinScreen,
  renderSignInScreen,
} from "./views/sign-in.js";

// M4 (HM-190): overlay ownership. `inboxMounted` is set per navigation so
// `?` goes to the inbox's own sheet on the two screens that bind it, and to
// the app's sheet everywhere else.
let keyState = initialKeyState();
let omnibox = null;
let sheet = null;
/** The sign-in dialog is up over the shell: a 401 now has nothing more to do,
 *  and the background loops stay stopped until it is done. */
let signInShowing = false;
/** The last navigation met a 401 the silent sign-in could not cure, so the
 *  view holds a skeleton; the next sign-in draws it. */
let viewStale = false;

/** Theme and Readability go on the root before the first paint, so nothing
 *  draws once in the wrong size or colours. The record lives in prefs.js,
 *  where the Settings screen can reach it too. */
function initTheme() {
  applyTheme(document.documentElement, readTheme());
  applyPrefs(document.documentElement, readPrefs());
}

const navigator = createNavigator({
  mount: (route) => mountRoute(route),
  render: (route, container, opts) => renderRoute(route, container, opts),
  after: (route, container, result) =>
    afterRoute(route, container, result, { focus: navigatedBefore }),
  isStale: (err) => err instanceof ApiError && err.status === 401,
  onStale: () => {
    viewStale = true; // sign-in is on screen; it draws this view when done
  },
  onError: (err, container, route) => {
    renderError(container, err);
    markReady(route);
  },
});

/** Whether a navigation has already finished drawing: the first load keeps
 *  focus where the browser puts it, so the skip link is the first Tab stop;
 *  every later navigation moves focus to the new page's heading. */
let navigatedBefore = false;

/** The address of the page on screen, without its `?inspect=`, once it has drawn. */
let drawnPage = null;

/** The address of the page being drawn, until it has drawn. */
let drawingPage = null;

/** The current address without its `?inspect=`. */
const pageOf = () => withoutInspect(window.location.hash || "#/");

/** The page on screen wrote its own query in the address: it is still the one that is there. */
function pageMoved() {
  if (drawnPage === null) drawingPage = pageOf();
  else drawnPage = pageOf();
}

function dispatch(route) {
  drawnPage = null;
  drawingPage = pageOf();
  drawNav(route);
  // The screens that bind `?` for their own inbox sheet. Tracked here rather
  // than sniffed from the DOM so the ownership rule stays a pure input to the
  // `keys.js` reducer.
  keyState = { ...keyState, inboxMounted: inboxOn(route) };
  viewStale = false;
  return navigator.navigate(route).then((outcome) => {
    if (outcome === "done") {
      navigatedBefore = true;
      if (drawingPage === pageOf()) drawnPage = drawingPage;
    }
    // `?inspect=<ref>` opens the inspector over the page it drew; no inspect, none open.
    if (outcome === "done" && route.view !== "inspect-ref") {
      void guardedImport(() => import("./inspect/panel.js")).then((panel) =>
        panel?.inspectAfterRoute(route, document.getElementById("view")),
      );
    }
    return outcome;
  });
}

/**
 * HM-190 — the app-level keyboard layer.
 *
 * One listener, one pure reducer (`keys.js`). It claims ⌘K, `/`, Escape and —
 * outside an inbox list — `?`, and it claims NOTHING else, so an inbox list
 * keeps its own keys while it has focus. Two facts are read here, per key,
 * because only the document knows them: whether a dialog the reducer does
 * not own is open (then no shortcut may stack a second overlay on it), and
 * whether single-key shortcuts are on (Readability).
 *
 * Escape closes an open tooltip first and claims nothing else, so a tooltip
 * inside a dialog never takes the dialog with it. An Escape nothing else
 * claimed, with no dialog open, closes the inspector or the assistant beside
 * the page.
 */
function installKeyboard() {
  document.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && dismissTooltip()) {
      event.preventDefault();
      return;
    }
    const dialogOpen = document.querySelector("dialog[open]:not([data-key-owned])") !== null;
    keyState = { ...keyState, singleKeys: readPrefs().singleKeys };
    const { state, effect, claimed } = globalKey(keyState, { ...keyShape(event), dialogOpen });
    keyState = state;
    if (claimed) event.preventDefault();
    if (effect === "open-omnibox") openOverlay();
    else if (effect === "close-omnibox") closeOverlay();
    else if (effect === "toggle-sheet") drawSheet();
    else if (effect === "close-sheet") drawSheet();
    else if (
      event.key === "Escape" &&
      !claimed &&
      !event.defaultPrevented &&
      document.querySelector("dialog[open]") === null
    ) {
      if (document.querySelector("#view > aside.inspector") !== null) {
        event.preventDefault();
        void guardedImport(() => import("./inspect/panel.js")).then((panel) =>
          panel?.closeInspector(),
        );
      } else if (document.querySelector("body > aside.assistant") !== null) {
        event.preventDefault();
        closeAssistant();
      }
    }
  });
}

/** Open the assistant about an object: its panel loads the first time. */
function openAssistant(opts) {
  void guardedImport(() => import("./assistant/panel.js")).then((panel) =>
    panel?.openAssistant(opts),
  );
}

/** Close the assistant's panel, when it was ever opened. */
function closeAssistant() {
  if (document.querySelector("[data-assistant]") === null) return;
  void guardedImport(() => import("./assistant/panel.js")).then((panel) => panel?.closeAssistant());
}

/** The page on screen is somebody else's, and is being loaded again. */
let leaving = false;

/** Who is signed in, asked again until Home says. */
const people = createPersonWatch({
  ask: async () => {
    const person = await personNow();
    if (person !== null) await keepPanelFor(person);
    return person;
  },
});

/** Tell the assistant's panel, when there is one, who is here; null when nobody can say. */
async function keepPanelFor(person) {
  if (leaving || document.querySelector("[data-assistant]") === null) return;
  const panel = await guardedImport(() => import("./assistant/panel.js"));
  panel?.keepAssistantFor(person);
}

/**
 * Who is signed in now, each time this tab signed in, whichever way, and before anything is
 * drawn for them: what it keeps of another person's conversation and what another person typed
 * is dropped, and a panel that was open for them closes, also when Home did not say who came,
 * which is null. A check that is made again later closes none for that.
 */
async function meetPerson() {
  void readAssistant();
  const person = await people.check();
  if (person === null) await keepPanelFor(null);
  return person;
}

/** What is over the page while nobody can say whose it is. */
let cover = null;

/**
 * Cover the page until Home says who is here: it was drawn for whoever was signed in before.
 * It is still there underneath, for when it was them.
 */
async function coverUntilKnown() {
  cover ??= openDialog({
    title: "Checking who is signed in",
    className: "modal card cover",
    initialFocus: "heading",
    inFront: true,
    body: el("p", { text: "Home hasn't said yet. This page comes back when it has." }),
    actions: [
      el("button", {
        class: "btn",
        type: "button",
        text: "Reload",
        onClick: () => window.location.reload(),
      }),
    ],
    // Closed any other way than by the answer: the page is not shown, it is loaded again.
    onClose: () => {
      if (cover !== null) window.location.reload();
    },
  });
  await people.known();
  if (leaving || cover === null) return;
  const open = cover;
  cover = null;
  open.close();
}

function openOverlay() {
  if (omnibox !== null) return;
  keyState = { ...keyState, omniboxOpen: true, sheetOpen: false };
  drawSheet();
  omnibox = openOmnibox({
    // What the menu can ask the assistant about: the object the page shows, or nothing.
    about: refOfPage(window.location.hash),
    onAsk: (ref, question) => openAssistant({ ref, question }),
    onClose: () => {
      omnibox = null;
      keyState = { ...keyState, omniboxOpen: false };
    },
  });
}

function closeOverlay() {
  if (omnibox === null) return;
  const open = omnibox;
  omnibox = null;
  open.close();
}

/** Help's "Keyboard shortcuts": the same sheet `?` opens. */
function openSheet() {
  closeOverlay();
  keyState = { ...keyState, sheetOpen: true, omniboxOpen: false };
  drawSheet();
}

/** The `?` bindings overlay. Rendered from `bindingSheet()` so the list and
 *  the reducer can never disagree about what a key does. It follows
 *  `keyState.sheetOpen`: open when it says open, closed when it does not. A
 *  sheet closed by its own Escape or backdrop tells the state through
 *  `onClose`, the way the command menu does. */
function drawSheet() {
  if (!keyState.sheetOpen) {
    if (sheet !== null) {
      const open = sheet;
      sheet = null;
      open.close();
    }
    return;
  }
  if (sheet !== null) return;
  sheet = openDialog({
    title: "Keyboard",
    className: "modal card sheet",
    dataset: { keyOwned: "" },
    dismissOnBackdrop: true,
    initialFocus: "heading",
    body: [
      ...bindingSheet(keyState.inboxMounted).flatMap((group) => [
        el("h3", { class: "sheet-section", text: group.section }),
        el(
          "ul",
          { class: "check-list" },
          group.bindings.map((b) =>
            el("li", null, [
              el("kbd", { class: "mono", text: b.keys }),
              el("span", { text: ` — ${b.does}` }),
            ]),
          ),
        ),
      ]),
      el("p", {
        class: "muted small",
        text: "Inbox keys work while the list has focus. Single-key shortcuts can be turned off in Settings.",
      }),
    ],
    actions: [
      el("button", {
        class: "btn btn-ghost",
        type: "button",
        text: "Close",
        onClick: () => {
          keyState = { ...keyState, sheetOpen: false };
          drawSheet();
        },
      }),
    ],
    onClose: () => {
      sheet = null;
      keyState = { ...keyState, sheetOpen: false };
    },
  });
}

async function boot() {
  initTheme();
  onSomebodyElse(() => {
    leaving = true;
    window.location.reload();
  });
  installLive();
  installTooltips();
  const appRoot = document.getElementById("app");
  // Signed back in after a 401. The request that met it is sent again by
  // api.js once this is done, so the view and anything typed into it stay as they are: only the
  // shell's own readings are taken again (the polls that ran while the session
  // was missing returned nothing). A view whose own load was refused, or a run
  // stream that ended with its session, is drawn again; neither holds a draft.
  // For somebody else the page is loaded again (`onSomebodyElse`): nothing the one before had
  // open or had typed is theirs. While nobody can say, it is covered.
  const resume = async () => {
    somebodySignedIn();
    if ((await meetPerson()) === null) await coverUntilKnown();
    if (leaving) return;
    if (document.hidden !== true) notifications.start();
    loadNavCounts();
    notifications.refresh();
    if (viewStale) dispatch(parseRoute(window.location.hash));
  };
  // The silent sign-in failed: ask over the view, never instead of it, so a
  // draft survives and focus goes back to it once the tab is signed in.
  const askToSignIn = () => {
    signInShowing = true;
    people.pause();
    notifications.stop();
    openSignInDialog({
      message: SESSION_ENDED,
      onSignedIn: () => {
        signInShowing = false;
        resumed = resume();
      },
      onClose: () => {
        // Dismissed without signing in: the next request that meets a 401 asks again.
        signInShowing = false;
      },
    });
  };
  // Several requests can answer 401 at once; they all wait on one attempt.
  let reauth = null;
  /** The last return after a sign-in, until it has drawn what it draws. */
  let resumed = Promise.resolve();
  /** Whether the page is on screen. Until then a sign-in is a step of its start, not a return. */
  let drawn = false;
  /** A request met a 401: sign the tab in again. Answers whether to send it once more. */
  const meetEnded = (info) => {
    if (signInShowing) return false;
    if (reauth === null) {
      const isReturn = drawn;
      reauth = signIn
        .recover({ drawn })
        .then((ok) => {
          if (isReturn && ok) resumed = resume();
          else if (isReturn) askToSignIn();
          return ok;
        })
        .finally(() => {
          reauth = null;
        });
    }
    return reauth.then(async (ok) => {
      if (!ok) return false;
      // Not before Home has said who came: what it brings may open over the page, and what
      // somebody else asked for is not sent for who is here now. The check of who it is asks
      // anew, so it never waits for itself.
      await resumed;
      if (leaving) return false;
      if (info?.stream === true) dispatch(parseRoute(window.location.hash));
      return true;
    });
  };
  const start = async () => {
    onAsk((opts) => openAssistant(opts));
    onUnauthorized(meetEnded);
    await meetPerson();
    renderShell(appRoot, {
      openOverlay: () => openOverlay(),
      openSheet: () => openSheet(),
      installKeyboard: () => installKeyboard(),
      redispatch: () => dispatch(parseRoute(window.location.hash)),
      pageMoved: () => pageMoved(),
      isSigningIn: () => signInShowing,
    });
    drawn = true;
    // While nobody knows who is here, Home is asked again at once when it may answer.
    onReachChange((state) => {
      if (state === "up") people.nudge();
    });
    window.addEventListener("online", () => people.nudge());
    document.addEventListener("visibilitychange", () => {
      if (document.hidden !== true) people.nudge();
    });
    startRouter((route, left) => {
      // Only `?inspect=` changed: the inspector opens or closes over the page as it
      // is, and focus goes back to what opened it. The page is not drawn again.
      if (
        !left &&
        route.view !== "inspect-ref" &&
        !viewStale &&
        drawnPage !== null &&
        pageOf() === drawnPage
      ) {
        const opener = document.activeElement;
        void guardedImport(() => import("./inspect/panel.js")).then((panel) =>
          panel?.inspectAfterRoute(route, document.getElementById("view"), { opener }),
        );
        return;
      }
      dispatch(route);
    });
  };
  const signedIn = await signIn.boot();
  if (signedIn.navigating === true) return;
  if (signedIn.signedIn) {
    start();
    return;
  }
  // Nothing on screen asks the server for anything until this tab is signed in.
  clear(appRoot);
  const main = el("main", { class: "view", id: "view", tabindex: "-1" });
  appRoot.appendChild(main);
  if (typeof signedIn.invite === "string") {
    renderJoinScreen(main, { code: signedIn.invite, onSignedIn: start });
    return;
  }
  renderSignInScreen(main, { message: signedIn.message ?? "", onSignedIn: start });
}

if (typeof document !== "undefined") boot();
