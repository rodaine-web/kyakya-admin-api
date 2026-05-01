const { createApp } = require("./app");
const { config } = require("./config");

const app = createApp();

app.listen(config.port, () => {
  console.log(`kyakya-admin-api listening on http://localhost:${config.port}/admin`);
});
