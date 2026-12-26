const WebSocket = require('ws');

const wss = new WebSocket.Server({
  port: process.env.PORT || 3000
});

const rooms = new Map();

wss.on('connection', (ws) => {

  ws.on('message', (data) => {
    try {
      const message = JSON.parse(data.toString());

      switch (message.type) {

        case 'CREATE': {
          if (!message.roomCode) break;

          // Prevent duplicate room codes
          if (rooms.has(message.roomCode)) {
            ws.send(JSON.stringify({
              type: 'ERROR',
              message: 'Room already exists'
            }));
            break;
          }

          rooms.set(message.roomCode, {
            host: ws,
            client: null
          });

          ws.send(JSON.stringify({
            type: 'ROOM_CREATED',
            roomCode: message.roomCode
          }));

          break;
        }

        case 'JOIN': {
          const room = rooms.get(message.roomCode);

          if (room && !room.client && room.host !== ws) {
            room.client = ws;

            room.host.send(JSON.stringify({
              type: 'CONNECTED'
            }));

            ws.send(JSON.stringify({
              type: 'CONNECTED'
            }));

          } else {
            ws.send(JSON.stringify({
              type: 'ERROR',
              message: 'Room not found or full'
            }));
          }

          break;
        }

        case 'SIGNAL': {
          const target = rooms.get(message.roomCode);

          if (target) {
            const peer =
              target.host === ws
                ? target.client
                : target.host;

            if (peer && peer.readyState === WebSocket.OPEN) {
              peer.send(data.toString());
            }
          }

          break;
        }
      }

    } catch (e) {
      console.error('Message error:', e);
    }
  });

  ws.on('close', () => {
    rooms.forEach((value, key) => {
      if (value.host === ws || value.client === ws) {
        rooms.delete(key);
      }
    });
  });

});

console.log(`WebSocket server running on port ${process.env.PORT || 3000}`);
