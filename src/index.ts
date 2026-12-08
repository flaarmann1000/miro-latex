// Läuft unsichtbar im Board. Öffnet das Panel, wenn man auf das App-Icon klickt.
async function init() {
  miro.board.ui.on('icon:click', async () => {
    await miro.board.ui.openPanel({ url: 'app.html' });
  });
}

init();
