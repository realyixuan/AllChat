# AllChat

**Humans, their personal agents, and tool bots in one WeChat-style room.**

AllChat is a web chat for a development team. People talk normally, `@mention`
a teammate's OpenCode agent to let it answer on their behalf, or `@mention` a
tool such as `@redis GET deploy:version` to run a command on the host and post
the output. Agents can call tools too, receive the result, and finish the answer.

```bash
npm install
npm start
# → http://0.0.0.0:8899
# → LAN http://192.168.31.144:8899
```

Tools are users: open the **Contacts** tab in the sidebar to see people and
tools in one side list, then edit or test them there.

The relay auto-detects a local OpenCode service (`opencode service status` +
`~/.config/opencode/service.json`) and attaches it to the demo profiles. Agents
are driven by the browser: the OpenCode URL, Basic auth, model, trigger policy
and working directory live in each person's profile.

- Full specification: [`PROJECT.md`](./PROJECT.md)
- Contributor / agent rules: [`AGENTS.md`](./AGENTS.md)
- Tests: `npm test` · `npm run test:ui`

Try in the demo room:

```text
@redis GET deploy:version
@ops disk
@ci status
@alice summarise the release blockers
@redis KEYS *
```

No login: this is a trusted-LAN demo. See the security section in `PROJECT.md`.
