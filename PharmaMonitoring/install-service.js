const path = require('node:path');
const { Service } = require('node-windows');

const service = new Service({
  name: 'PharmaMonitoring',
  description: 'Monitor de OTs pendientes entre PharmaTest, Opcenter y QADBuffer.',
  script: path.join(__dirname, 'server.js'),
});

service.on('install', () => {
  console.log('Servicio PharmaMonitoring instalado.');
  service.start();
});

service.on('alreadyinstalled', () => {
  
  console.log('El servicio PharmaMonitoring ya está instalado.');
});

service.on('start', () => {
  console.log('Servicio PharmaMonitoring iniciado.');
});

service.on('error', (error) => {
  console.error('No se pudo instalar o iniciar PharmaMonitoring:', error);
  process.exitCode = 1;
});

service.install();
