# Installing Sphurana

**You need:** the file you were given, and Administrator access on the
customer's server. No internet needed.

---

# Windows

### 1. Right-click the ZIP file and choose **Extract All**

### 2. Open the folder and double-click **CHECK-FIRST.cmd**

Click **Yes** when Windows asks for permission. This checks the machine and
changes nothing. If Windows shows a blue "Windows protected your PC" box,
click **More info**, then **Run anyway**.

Wait for the last line:

- **"This machine is ready to install Sphurana"** → go to step 3.
- Anything marked **[FAIL]** → each line tells you what to fix. Fix it and
  double-click CHECK-FIRST.cmd again.

### 3. Double-click **INSTALL.cmd**

Click **Yes** for permission. Then press **Enter** twice — once for the server
address, once to skip the certificate.

Wait for the green box. Done.

---

# Linux

### 1. Extract and run

```
tar -xzf sphurana-*-linux.tar.gz
cd sphurana-*/
./CHECK-FIRST.sh
```

Enter the machine's password if asked. Then, if it says the machine is ready:

```
./INSTALL.sh
```

Press **Enter** twice when asked.

---

# When it finishes

The green box shows the web address and the sign-in details. Do these four
things before you leave:

1. **Open the address** in a browser. It shows a certificate warning — click
   **Advanced**, then continue. This is normal, not a fault.
2. **Sign in** with the details in the green box.
3. **Open Access Control** and tick the screens the `Sphurana_app` account
   should see. *Until you do this, that account sees nothing at all.*
4. **Connect to the customer's database** once, to check it works.

---

# Things people ask

**Does this break IIS or the other websites on this machine?**
No. Sphurana uses its own port (8443) and its own service. It never touches
IIS, its websites, its settings, or ports 80 and 443.

**Why is there a port number in the address?**
Because ports 80 and 443 belong to IIS. Sphurana's address always ends in
`:8443` — the installer prints the full address.

**It says Node.js is missing and there is no internet.**
Install Node.js 22 (or newer) on the machine, then run INSTALL again. That is
the only thing the bundle cannot install by itself.

**Can I run INSTALL again?**
Yes, as many times as you like. It upgrades in place and keeps the existing
settings.

**How do I remove it?**

Windows — in an Administrator PowerShell, in the extracted folder:

```
powershell -ExecutionPolicy Bypass -File .\deploy\install.ps1 -Uninstall
```

Linux:

```
sudo ./deploy/install.sh --uninstall
```

---

# If something is wrong

Send the Sphurana team the log file named at the bottom of the installer
output, plus:

Windows:

```
Get-Content C:\ProgramData\Sphurana\logs\Sphurana.err.log -Tail 50
```

Linux:

```
journalctl -u sphurana -n 50 --no-pager
```

---

*Sphurana team: `deploy/bundle.sh` builds these bundles.
`deploy/answers.example.conf` covers unattended installs for repeat sites.
Background on the deployment design is in [DEPLOYMENT.md](../DEPLOYMENT.md).*
