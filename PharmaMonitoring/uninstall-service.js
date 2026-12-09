const path = require('node:path');
const { Service } = require('node-windows');

const service = new Service({
  name: 'PharmaMonitoring',
  script: path.join(__dirname, 'server.js'),
});

service.on('uninstall', () => {
  console.log('Servicio PharmaMonitoring desinstalado.');
});

service.on('notinstalled', () => {
  console.log('El servicio PharmaMonitoring no está instalado.');
});

service.on('error', (error) => {
  console.error('No se pudo desinstalar PharmaMonitoring:', error);
  process.exitCode = 1;
});

service.uninstall();
