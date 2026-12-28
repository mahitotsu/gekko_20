import { accountName, start } from './host.ts';
import { isFull, linesView, type Lines } from './lines.ts';

const app = start<Lines>('gekko-transactions', (d) => { view.show(d); void account.load(); }, ['inline', 'fullscreen']);
const account = accountName(app, () => view.render());
const view = linesView(app, account.text);
let wasFull = false;
app.addEventListener('hostcontextchanged', () => { if (isFull(app) !== wasFull) { wasFull = !wasFull; view.render(); } });
