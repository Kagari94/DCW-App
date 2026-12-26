// Home stereo and alarm tools use the same Raspberry Pi service.
const axios = require('axios');

async function piRequest(config, method, endpoint, body) {
    const res = await axios({
        method,
        url: `${config.PI_BASE_URL}${endpoint}`,
        data: body,
        headers: { 'x-app-token': config.PI_APP_TOKEN, 'Content-Type': 'application/json' },
    });
    return res.data;
}

const definitions = [
    {
        type: 'function',
        function: {
            name: 'play_music',
            description:
                'Plays music through the home stereo, via the Raspberry Pi speaker. Can play the ' +
                "user's Liked Songs, one of the user's own playlists by name, or search Spotify's " +
                'public catalog for a playlist.',
            parameters: {
                type: 'object',
                properties: {
                    liked_songs: {
                        type: 'boolean',
                        description:
                            'Set true to play the user\'s Spotify Liked/Saved Songs. If true, ' +
                            'playlist and scope are ignored. Use this whenever the user says things ' +
                            'like "play my liked songs" or "play my favorites".',
                    },
                    playlist: {
                        type: 'string',
                        description:
                            'Playlist name to look up, or an exact spotify:playlist:... URI. ' +
                            'Ignored if liked_songs is true.',
                    },
                    scope: {
                        type: 'string',
                        enum: ['mine', 'public'],
                        description:
                            '"mine" (default) matches playlist by name against the user\'s own library ' +
                            '(owned or followed) — use this whenever the user refers to "my" playlist. ' +
                            '"public" searches Spotify\'s public catalog instead — use this for playlists ' +
                            'the user doesn\'t own, e.g. "play some lofi beats".',
                    },
                },
                required: [],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'stop_music',
            description: 'Stops whatever is currently playing on the home stereo.',
            parameters: { type: 'object', properties: {} },
        },
    },
    {
        type: 'function',
        function: {
            name: 'set_volume',
            description: 'Sets the home stereo volume.',
            parameters: {
                type: 'object',
                properties: {
                    percent: { type: 'number', description: 'Volume from 0 to 100' },
                },
                required: ['percent'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'set_alarm',
            description:
                'Sets a daily alarm that plays music through the home stereo at a given time. Can ' +
                "target the user's Liked Songs, one of their own playlists by name, or a public " +
                'Spotify playlist.',
            parameters: {
                type: 'object',
                properties: {
                    time: { type: 'string', description: '24-hour time as HH:MM, e.g. "07:00"' },
                    liked_songs: {
                        type: 'boolean',
                        description: 'Set true to play Liked Songs when this alarm fires. If true, playlist/scope are ignored.',
                    },
                    playlist: {
                        type: 'string',
                        description: 'Playlist name or spotify:playlist:... URI. Ignored if liked_songs is true.',
                    },
                    scope: {
                        type: 'string',
                        enum: ['mine', 'public'],
                        description:
                            '"mine" (default) matches against the user\'s own playlists. "public" ' +
                            'searches Spotify\'s public catalog instead.',
                    },
                    id: {
                        type: 'string',
                        description: 'Optional — pass an existing alarm id to edit it instead of creating a new one',
                    },
                },
                required: ['time'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'cancel_alarm',
            description: 'Cancels a previously set alarm by its id. Use list_alarms first if the id is unknown.',
            parameters: {
                type: 'object',
                properties: { id: { type: 'string' } },
                required: ['id'],
            },
        },
    },
    {
        type: 'function',
        function: {
            name: 'list_alarms',
            description: 'Lists all currently scheduled alarms, with their ids, times, and what they play.',
            parameters: { type: 'object', properties: {} },
        },
    },
];

const handlers = {
    play_music: ({ playlist, scope, liked_songs }, config) =>
        piRequest(config, 'post', '/play', { playlist, scope, liked_songs }),
    stop_music: (args, config) => piRequest(config, 'post', '/stop', {}),
    set_volume: ({ percent }, config) => piRequest(config, 'post', '/volume', { percent }),
    set_alarm: ({ time, playlist, scope, liked_songs, id }, config) =>
        piRequest(config, 'post', '/alarms', { time, playlist, scope, liked_songs, id }),
    cancel_alarm: ({ id }, config) => piRequest(config, 'delete', `/alarms/${id}`),
    list_alarms: (args, config) => piRequest(config, 'get', '/alarms'),
};

module.exports = { definitions, handlers };
