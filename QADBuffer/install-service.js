const path = require('node:path');
const { Service } = require('node-windows');

const service = new Service({
  name: 'PharmaBuffer',
  description: 'API PharmaBuffer para administrar TemporaryRevision en XML.',
  script: path.join(__dirname, 'server.js'),
  env: [{ name: 'PORT', value: '3400' }],
});

service.on('install', () => {
  console.log('Servicio PharmaBuffer instalado.');
  service.start();
});

service.on('alreadyinstalled', () => {
  console.log('El servicio PharmaBuffer ya está instalado.');
});

service.on('start', () => {
  console.log('Servicio PharmaBuffer iniciado en el puerto 3400.');
});

service.on('error', (error) => {
  console.error('No se pudo instalar o iniciar PharmaBuffer:', error);
  process.exitCode = 1;
});

service.install();
