'use strict';

const { createGameApi, RedisRoomStore, handleApiRequest } = require('../server/game-api');

const api = createGameApi({ store: new RedisRoomStore() });

module.exports = async function handler(req, res) {
  await handleApiRequest(req, res, api);
};
