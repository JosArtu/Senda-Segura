// Creates a staff account from the command line without exposing the password in history:
//   npm run create-admin -- <username> "<display name>" [ranger|admin]
// The password is read from the STAFF_PASSWORD environment variable.
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { openDatabase } from '../src/db.js';
import { PASSWORD_MIN_LENGTH } from '../src/services/passwords.js';

const [username, displayName, role = 'admin'] = process.argv.slice(2);
const password = process.env.STAFF_PASSWORD;

if (!username || !displayName || !['ranger', 'admin'].includes(role)) {
  console.error('Uso: npm run create-admin -- <usuario> "<nombre visible>" [ranger|admin]');
  process.exit(1);
}
if (!password || password.length < PASSWORD_MIN_LENGTH) {
  console.error(`Define STAFF_PASSWORD con al menos ${PASSWORD_MIN_LENGTH} caracteres.`);
  process.exit(1);
}

const config = loadConfig();
const db = openDatabase(config.databasePath);
const { services } = createApp({ config, db });
try {
  const user = await services.auth.createUser({ username, displayName, password, role });
  console.log(`Cuenta creada: ${user.username} (${user.role})`);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
} finally {
  db.close();
}
