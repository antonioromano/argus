# Throwaway SSH bastion for the opt-in tunnel integration test
# (server/src/services/db/ssh/ssh.integration.test.ts). Built and run by scripts/ssh-it.sh.
# The build context holds only the test public key (id_ed25519.pub); nothing secret lands here.
FROM alpine:3.20

# adduser leaves the password locked ("!"). Without PAM, sshd refuses every login to a locked
# account, public key included, so the hash becomes "*": no password can match, logins by key work.
RUN apk add --no-cache openssh \
 && ssh-keygen -A \
 && adduser -D -s /bin/sh argus \
 && sed -i 's/^argus:!:/argus:*:/' /etc/shadow \
 && grep -q '^argus:\*:' /etc/shadow \
 && install -d -m 700 -o argus -g argus /home/argus/.ssh

# StrictModes: the user owns .ssh (700) and the file (600).
COPY --chown=argus:argus --chmod=600 id_ed25519.pub /home/argus/.ssh/authorized_keys

EXPOSE 2222
CMD ["/usr/sbin/sshd", "-D", "-e", "-p", "2222", "-o", "AllowTcpForwarding=yes", "-o", "PasswordAuthentication=no", "-o", "PermitRootLogin=no"]
