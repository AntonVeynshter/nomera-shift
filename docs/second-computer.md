# One page for two computers

The project, its pictures and the page stay on one computer, the host. Agents on a second computer take tasks, show their work and stand in line for the editor in the same project. You keep answering on the host.

Shift opens nothing by itself. It uses SSH, which you switch on, with a key that can only call Shift for one project.

## What you switch on, and what it opens

| Switched on | What it opens |
| --- | --- |
| The SSH server of the host | One port, usually 22, for the computers your firewall lets in |
| One line in the SSH key file | One program for the owner of that key. No shell, no terminal, no forwarding, no other command |
| One small file per second computer | One project. Agents there may read tasks and instructions, take and report work, send pictures, write notes and use the line for shared things |

Through the link nobody can accept or send back work, make or delete a rule, read a file of the host, run a command or change a setting. There is no such call. The only files that travel back are copies with your own marks. The file is read again for every call, so switching it off works at once. Everybody who has the key counts as that computer. An agent there cannot act as an agent or person of the host, but it can name any session of its own.

## Set it up

Both computers need the same version of Shift, and the second one its own copy of the game.

1. **On the second computer** make a key only for this and copy its public half, the `.pub` file, to the host.

   ```sh
   ssh-keygen -t ed25519 -f ~/.ssh/shift_host
   ```

   The agents have to use it without you, so either leave the passphrase empty or load the key into your SSH agent.

2. **On the host**, in the project folder, write the permission. It prints one line for the SSH key file and the command for step 5.

   ```sh
   nomera-shift link allow laptop
   ```

   The line names this copy of Shift. If a launcher on the host always starts the current version, add `--program PATH` with its full path. Then the line stays valid after an update.

3. **On the host** add the printed line, followed by the public key, all in one line.

   - macOS and Linux: `~/.ssh/authorized_keys` of the account that owns the project.
   - Windows, ordinary account: `.ssh\authorized_keys` in the folder of that account.
   - Windows, administrator account: `C:\ProgramData\ssh\administrators_authorized_keys`. Only administrators and the system may have access to it, see [Microsoft's guide](https://learn.microsoft.com/windows-server/administration/openssh/openssh-server-configuration).

4. **On the host** switch on the SSH server. On macOS this is *Remote Login* in the sharing settings. On Windows add the optional feature *OpenSSH Server* and start the service `sshd`. Let the firewall admit only the second computer, and set `PasswordAuthentication no` in `sshd_config`, otherwise the port also accepts passwords.

5. **On the second computer** give the host a name in `~/.ssh/config`, compare its fingerprint once, then connect the folder of the game.

   ```text
   Host studio
     HostName 192.0.2.10
     User NAME
     IdentityFile ~/.ssh/shift_host
     IdentitiesOnly yes
   ```

   ```sh
   ssh studio whoami
   cd my-game
   nomera-shift connect --link studio:PROJECT
   ```

   The first command must answer `LINK_DISABLED`. If it prints a user name, the key can do too much: stop and correct step 3. `connect` tries the link before it changes a file, lists every change and has `--undo`.

If the editor of the second computer is another one than that of the host, give it its own name, for example `--shared "laptop editor=Godot"`. Otherwise both stand in one line.

## Switch it off

```sh
nomera-shift link off laptop
```

The next call is refused. A call that is already running may finish. To close the door for good, also delete the line from the SSH key file and stop the SSH server if nothing else needs it.

## When the connection breaks

Pictures travel in pieces of up to 512 KB. Each file is checked by its SHA-256 at the end, and a broken transfer goes on where it stopped. Every call carries its own number. Repeating it returns the first result, so there is never a second submission, note or turn. What you wrote is kept until it has arrived.

While the host is out of reach, agents keep working on their files. Before a shared editor Claude Code asks you and Codex warns. Ordinary commands do not wait for the network. Once a minute one call tells the page that the agent is still there.

The `nomera-shift link ALIAS PROJECT ACTION` command and its MCP server offer the same calls to other programs. See [the owner's guide](../ADMIN_GUIDE.md#connect-another-client-to-one-project).
