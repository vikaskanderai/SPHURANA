# Installing Sphurana at a customer site

**You need:** the bundle file you were given, and Administrator / root access on
the customer's server. You do **not** need internet access.

Everything is automatic. The installer checks the machine first and tells you
exactly what is wrong if it cannot continue. It changes nothing until every
check passes.

---

## Linux

```
tar -xzf sphurana-*-linux.tar.gz
cd sphurana-*/
sudo ./deploy/install.sh
```

## Windows

Right-click PowerShell, choose **Run as Administrator**, then:

```
Expand-Archive sphurana-*-windows.zip -DestinationPath C:\Temp
cd C:\Temp\sphurana-*
.\deploy\install.ps1
```

---

## What it asks you

Only two things, and you can press Enter for both.

| Question | What to enter |
|---|---|
| Server address | The hostname or IP the customer will type into their browser. If unsure, press Enter to accept the machine's own name. |
| Certificate file | Press Enter to skip, unless the customer handed you a certificate file. |

## The sign-in details

These are the same at every site. You do not set them and you are not asked
for them — the installer configures them for you.

| Account | Password | What it can do |
|---|---|---|
| `Sphurana_dev` | `sphurana@admin007` | Everything, including granting access to the other account |
| `Sphurana_app` | `sphurana@987` | Only the screens `Sphurana_dev` has ticked |

The installer prints these again at the end, so you do not need to memorise
them.

If a customer asks for their own passwords, edit the settings file named in
the installer's output and restart the service — the commands are printed in
the summary.

## When it finishes

It prints a green box with the address and tells you what to do next. Do those
four things before you leave site. The important one:

> **Sign in as `Sphurana_dev`, open Access Control, and tick the screens
> `Sphurana_app` is allowed to see.**

Until you do that, the `Sphurana_app` account can log in but sees nothing at
all. That is deliberate, not a fault.

---

## If something goes wrong

**The installer stopped and printed `[FAIL]` lines.** Each one tells you the
fix. Do those, then run the installer again. It is safe to run as many times
as you like.

**You want to check a machine before committing to an install:**

```
sudo ./deploy/install.sh --check
```

```
.\deploy\install.ps1 -Check
```

That runs every check and changes nothing at all.

**The install finished but a check failed.** Send the Sphurana team the log
file named at the bottom of the output, plus:

```
journalctl -u sphurana -n 50 --no-pager
```

```
Get-Content C:\ProgramData\Sphurana\logs\Sphurana.err.log -Tail 50
```

**You need to remove it:**

```
sudo ./deploy/install.sh --uninstall
```

```
.\deploy\install.ps1 -Uninstall
```

---

## Two things to tell the customer

**1. The browser will warn about the certificate.** Unless the customer gave
you a real certificate, the first visit shows a security warning. Click
Advanced, then continue. This is expected and does not mean the install failed.

**2. Restarting the server while someone is using the Query Log screen leaves
their database logging every single statement.** It does not stop on its own
and it will fill their disk. If that happens:

```
cd /opt/sphurana && sudo -u sphurana npm run cleanup
```

```
cd C:\Sphurana; npm run cleanup
```

It asks for the database connection details and resets the logging settings.

---

## For repeat installs (same settings at several sites)

Copy `deploy/answers.example.conf`, fill it in, and run:

```
sudo ./deploy/install.sh --answers site.conf --unattended
```

```
.\deploy\install.ps1 -Answers site.conf -Unattended
```

The file contains passwords — delete it from the customer's machine afterwards.

---

*For the Sphurana team: `deploy/bundle.sh` builds these bundles. Full
background on how the deployment is put together is in
[DEPLOYMENT.md](../DEPLOYMENT.md).*
