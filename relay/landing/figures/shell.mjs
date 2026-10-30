// Fig 4: the shell CLI in a terminal, drawn from its real output
// (shell/bin/agent-socket-shell.mjs): the link it prints, one command already
// run and the next one waiting for a key, with the four ideas numbered and
// explained beside it. Inter throughout, like Fig 3.

export function shellHtml() {
  const n = (i) => `<span class="pp-n" aria-hidden="true">${i}</span>`
  const key = (k, what) => `<span class="sh-k"><span class="sh-key">${k}</span>${what}</span>`
  return `<figure class="pp sh" aria-labelledby="sh-cap">
  <div class="pp-plate">
    <div class="pp-corner pp-fig" aria-hidden="true">Fig 4</div><div class="pp-corner pp-title" aria-hidden="true">The shell, in your terminal</div>
    <div class="pp-grid sh-grid">
      <div class="sh-term" role="img" aria-label="A terminal running the Agent Socket shell: the link it printed, a command that listed the largest folders and ran, and a command to delete Xcode build products waiting for Enter, n, e, a or q.">
        <div class="sh-bar">Terminal · npx @agent-socket/shell</div>
        <div class="sh-body">
          <div class="sh-line sh-mut">agent-socket shell 0.1.0 · palash@macbook · zsh</div>
          <div class="sh-block">${n(1)}<div class="sh-line"><b>Link (copied):</b></div><div class="sh-line sh-link">https://agentsocket.dev/v1/t/as_9F3K…/agents.md</div><div class="sh-line sh-mut">Ends at 15:02 · q or Ctrl-C ends it now.</div></div>
          <div class="sh-block">${n(2)}<div class="sh-rule">3 · 14:06:12</div><div class="sh-line"><span class="sh-mut">why:</span> see what takes the space in your home folder</div><div class="sh-line sh-cmd"><i>$</i> du -xh -d1 ~ | sort -h | tail -5</div></div>
          <div class="sh-block">${n(3)}<div class="sh-out"><span>8.2G</span><span>~/Downloads</span><span>19G</span><span>~/Library/Containers</span><span>31G</span><span>~/Library/Developer</span></div><div class="sh-line sh-ok">✓ <span class="sh-mut">exit 0 · 2.4 s · sent</span></div></div>
          <div class="sh-block sh-wait">${n(4)}<div class="sh-rule">4 · 14:06:40</div><div class="sh-line"><span class="sh-mut">why:</span> remove the old Xcode build products (31 GB)</div><div class="sh-line sh-cmd"><i>$</i> rm -rf ~/Library/Developer/Xcode/DerivedData</div><div class="sh-keys">${key("Enter", "run")}${key("n", "refuse")}${key("e", "edit and run")}${key("a", "auto")}${key("q", "end")}</div></div>
        </div>
      </div>
      <ol class="pp-notes">
        <li>${n(1)}<div><b>One link, gone when you close it.</b> <b>q</b>, Ctrl-C or the timer (60 minutes) ends the session and the link stops working. Nothing stays installed on your machine.</div></li>
        <li>${n(2)}<div><b>One command at a time, with its reason.</b> The agent says why it wants to run something, and you see the exact command before anything happens.</div></li>
        <li>${n(3)}<div><b>The output goes back to the agent.</b> It shows in your terminal, and the agent gets the exit code and the text, long output cut in the middle. <span class="chip">sudo</span> asks you for the password right there.</div></li>
        <li>${n(4)}<div><b>Nothing runs until you press Enter.</b> <b>n</b> refuses it, with a note back to the agent like "keep DerivedData, look at Docker instead". <b>e</b> edits it first. <b>a</b> lets the next ones run as they arrive while you watch.</div></li>
      </ol>
    </div>
  </div>
  <figcaption id="sh-cap" class="iso-legend"><span class="iso-caption">A cloud agent cleaning up a full disk. The commands and folders are an example.</span></figcaption>
</figure>`
}

export const SHELL_CSS = `
.sh-grid{grid-template-columns:400px 1fr}
.sh-term{position:relative;background:#0f0f12;color:#e8e8ec;border-radius:12px;font-size:12px;line-height:1.5;font-variant-numeric:tabular-nums;box-shadow:0 1px 0 #ffffff14 inset,0 18px 40px -18px #00000066,0 0 0 1px #00000014}
.sh-bar{padding:8px 12px;border-bottom:1px solid #2a2a30;color:#8c8c93;font-size:11.5px}
.sh-body{padding:10px 12px 12px;display:grid;gap:10px}
.sh-block{position:relative;display:grid;gap:2px}
.sh-line{overflow-wrap:anywhere}
.sh-mut{color:#8c8c93}
.sh-link{color:#ff8fb3}
.sh-rule{display:flex;align-items:center;gap:8px;color:#8c8c93;font-size:11.5px}
.sh-rule::after{content:"";flex:1;border-top:1px solid #2a2a30}
.sh-cmd{font-weight:600;color:#fff}.sh-cmd i{font-style:normal;color:#8c8c93;font-weight:400;margin-right:4px}
.sh-out{display:grid;grid-template-columns:44px 1fr;color:#c8c8ce}
.sh-ok{color:#5ad06a}
.sh-wait{padding:8px 10px 10px;margin:0 -4px;border-radius:8px;background:#1a1a1f;border:1px solid #34343b}
.sh-keys{margin-top:6px;display:flex;flex-wrap:wrap;align-items:center;gap:4px 12px;color:#c8c8ce;font-size:11.5px}
.sh-k{display:inline-flex;align-items:center;gap:5px;white-space:nowrap}
.sh-key{padding:0 6px;border:1px solid #44444c;border-bottom-width:2px;border-radius:4px;color:#fff;font-size:11px}
.sh-term .pp-n{position:absolute;left:-30px;top:0;box-shadow:0 0 0 3px #fcfcfb}
.sh-wait .pp-n{left:-26px;top:8px}
@media (max-width:980px){.sh-grid{grid-template-columns:340px 1fr}}
@media (max-width:820px){.sh-grid{grid-template-columns:minmax(0,1fr)}.sh-term{margin-left:30px;max-width:calc(100% - 30px)}}
`
