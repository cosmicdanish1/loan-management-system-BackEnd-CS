// Creates a level-1 (full rights) test user "apitest_admin" and stores its password in tests/api-sweep/.test-credentials.json
require('dotenv').config({ path: require('path').join(__dirname, '../../.env') });
const { Client } = require('pg'), bcrypt = require('bcrypt'), fs = require('fs'), path = require('path'), crypto = require('crypto');
(async () => {
  const c = new Client({ host: process.env.DB_HOST, port: +process.env.DB_PORT, user: process.env.DB_USERNAME, password: process.env.DB_PASSWORD, database: process.env.DB_DATABASE });
  await c.connect();
  const pw = 'Apt' + crypto.randomBytes(6).toString('hex') + '#9';
  const hash = await bcrypt.hash(pw, 10);
  const ex = await c.query("select userid from usermaster where susername='apitest_admin'");
  if (ex.rowCount) await c.query('update usermaster set spassword=$1, userlevelid=1, enable_disable=$2 where susername=$3', [hash, 'E', 'apitest_admin']);
  else {
    const id = (await c.query('select max(userid)+1 n from usermaster')).rows[0].n;
    await c.query("insert into usermaster (userid,susername,spassword,userlevelid,enable_disable,date_of_creation,login_status,pass_transaction_flag,first_name,last_name) values ($1,'apitest_admin',$2,1,'E',now(),'N','Y','Api','Test')", [id, hash]);
  }
  fs.writeFileSync(path.join(__dirname, '.test-credentials.json'), JSON.stringify({ user: 'apitest_admin', pass: pw }));
  console.log('ok'); await c.end();
})().catch(e => { console.error(e.message); process.exit(1); });
