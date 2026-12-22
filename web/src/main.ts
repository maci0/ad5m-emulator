// Interim landing page until the printer view lands.
const app = document.querySelector('#app');
const text = document.createElement('p');
text.textContent =
  'AD5M digital twin, in development. The 3D printer view is not published yet. ' +
  'The panels below run on simulated data; the official firmware is not running in this version. ' +
  'Independent project, not affiliated with FlashForge.';
const link = document.createElement('a');
link.href = './panels.html';
link.textContent = 'Open the instrument panels';
app?.append(text, link);
export {};
