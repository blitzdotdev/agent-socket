// Fig 3: the extension's popup on a connected tab, a real screenshot (relay/public/media/popup.webp: the store test's
// connected popup, whole, at 2x; the AI's message and the site are the test's), with its controls numbered and
// explained beside it. The numbers sit at the rows' heights in the image, in percent.

const MARKS = [
  [1, 36.7],  // the tab
  [2, 44.6],  // the AI's message and the message box
  [3, 66.5],  // Auto-stop
  [4, 71.8],  // Site access
  [5, 77.3],  // Pop out
  [6, 87.8],  // Activity
  [7, 94.5],  // Disconnect tab
]

export function popupHtml() {
  const n = (i) => `<span class="pp-n" aria-hidden="true">${i}</span>`
  return `<figure class="pp" aria-labelledby="pp-cap">
  <div class="pp-plate">
    <div class="pp-corner pp-fig" aria-hidden="true">Fig 3</div><div class="pp-corner pp-title" aria-hidden="true">The extension, on a connected tab</div>
    <div class="pp-grid">
      <div class="pp-pop">
        <img src="/media/popup.webp" width="360" height="673" loading="lazy" decoding="async" alt="The Agent Socket popup on a connected tab, Plan a trip on trips.example: the plug seated in its socket, Agent connected, the AI's last message with a box to write back, and the rows Auto-stop, Site access, Pop out, Messages and Activity, then Disconnect tab.">
        ${MARKS.map(([i, y]) => `<span class="pp-n pp-at" style="top:calc(${y}% - 9px)" aria-hidden="true">${i}</span>`).join("")}
      </div>
      <ol class="pp-notes">
        <li>${n(1)}<div><b>One tab per link.</b> The agent reaches the tab you connected and nothing else in the browser. Connect another tab and it gets its own link, timer and limits.</div></li>
        <li>${n(2)}<div><b>Talk while it works.</b> The AI says what it's doing here and in a bar on the page, and you write back in the box. When it needs a decision it asks with buttons, in both places. Messages has the whole conversation; several agents in one tab hear each other. Turn on notifications in Settings, and it can tell you when it's done or needs you while you're elsewhere.</div></li>
        <li>${n(3)}<div><b>It stops by itself.</b> A session ends 60 minutes after you connect, unless you change the timer or tap No timer. When it runs out, the link dies at once.</div></li>
        <li>${n(4)}<div><b>Locked to the site you chose.</b> If the tab ends up somewhere else, from a redirect or a link the agent clicked, its calls are refused until you allow that site. All sites lifts the lock for this tab.</div></li>
        <li>${n(5)}<div><b>Pop out.</b> Moves the tab into its own small window, without reloading it. There it is the front tab, so switching tabs in your other window doesn't pause it.</div></li>
        <li>${n(6)}<div><b>A log of everything it did.</b> Every action, refused ones included, kept on your computer for 7 days. Typed text stays hidden unless you ask for full detail.</div></li>
        <li>${n(7)}<div><b>Stop means stop.</b> One click ends the session and the link with it; closing the tab does the same. The bar on the page has its own Stop.</div></li>
      </ol>
    </div>
  </div>
  <figcaption id="pp-cap" class="iso-legend"><span class="iso-caption">The popup on a connected tab, from the extension itself. The site and the AI's message are an example.</span></figcaption>
</figure>`
}

export const POPUP_CSS = `
.pp{margin:30px 0 0}
.pp-plate{position:relative;border-radius:12px;box-shadow:0 0 0 1px var(--rule);background:#fcfcfb;padding:48px 28px 34px}
.pp-corner{position:absolute;top:18px;font-size:12px;color:var(--muted)}
.pp-fig{left:20px;color:var(--text)}.pp-title{right:20px}
.pp-grid{display:grid;grid-template-columns:330px 1fr;gap:40px;align-items:start}
.pp-pop{position:relative;margin-left:30px;width:300px}
.pp-pop img{display:block;width:100%;height:auto;border-radius:12px;box-shadow:0 0 0 1px #0000000f,0 18px 40px -18px #00000040}
.pp-n{display:inline-grid;place-items:center;width:18px;height:18px;border-radius:50%;background:#fff;color:#1d1d20;border:1px solid #c9c9c6;font-size:10.5px;font-weight:600;font-variant-numeric:tabular-nums}
.pp-at{position:absolute;left:-30px;box-shadow:0 0 0 3px #fcfcfb}
.pp-notes{list-style:none;margin:0;padding:0;display:grid;gap:16px;font-size:14px;line-height:1.5}
.pp-notes li{display:grid;grid-template-columns:28px 1fr;align-items:start}
.pp-notes li .pp-n{margin-top:1px}
.pp-notes b{color:var(--ink);font-weight:550}
@media (max-width:820px){.pp-plate{padding:46px 16px 26px}.pp-grid{grid-template-columns:minmax(0,1fr);gap:26px}.pp-grid>*{min-width:0}.pp-pop{max-width:min(300px,calc(100% - 30px))}}
`
