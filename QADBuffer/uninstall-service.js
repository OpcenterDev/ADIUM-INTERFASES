const path = require('node:path');
const { Service } = require('node-windows');

const service = new Service({
  name: 'PharmaBuffer',
  script: path.join(__dirname, 'server.js'),
});

service.on('uninstall', () => {
  console.log('Servicio PharmaBuffer desinstalado.');
});

service.on('notinstalled', () => {
  console.log('El servicio PharmaBuffer no está instalado.');
});

service.on('error', (error) => {
  console.error('No se pudo desinstalar PharmaBuffer:', error);
  process.exitCode = 1;
});

service.uninstall();
