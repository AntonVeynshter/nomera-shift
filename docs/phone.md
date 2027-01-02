# Send one picture from a phone

Use this only on a trusted home network. **The link uses HTTP.** Anyone able to observe that traffic could see the picture, the words and the upload key. Keep the QR code private. Do not use shared, guest or public Wi-Fi. Do not forward the port or make a firewall exception for this.

1. Open the project page on your computer. Connect the phone to the same home network.
2. Select **Receive from phone** and read the notice. Start a ten-minute link when you are ready.
3. Scan the code. Take or select a picture, describe what needs changing and send it.
4. Look in **All tasks**. The picture becomes the original for a new task. Check there first if the phone loses its connection after sending. Start a fresh link for the next picture.

## What opens

The project page stays on the computer's loopback address. Phone intake is off at startup. Starting it opens a **second** temporary HTTP listener on one private IPv4 address and an automatically assigned port. Shift prefers Wi-Fi and avoids common virtual interfaces. On a computer with several networks, check the address shown. Stop the link if it selected the wrong network. The browser or operating system may refuse access. You can always move the file to the computer and drop it on the project page instead.

Other devices that can reach this address can load a blank upload form. The QR link contains a fresh random 256-bit key after the number sign. The phone removes this fragment from the address bar and sends the key with the upload. A holder of the link can add **one** picture with words. Treat a picture and its caption like any other input from someone with that link. The temporary server has no action for reading a project, taking work, viewing stored pictures, answering a review or making rules. It returns no task or project data.

The link stops after use or ten minutes, whichever comes first. You can also stop it by hand. Closing the review page signals a stop. If that signal is lost, the receiver closes after 75 seconds without a check-in. Closing the foreground command stops the receiver too. A sleeping tab may therefore need a new code. No service is installed.

## Images

The phone browser opens JPEG and PNG and follows image orientation. HEIC needs support in that browser. If it cannot open a photo, export it as JPEG or PNG and try again. The browser redraws the picture locally before sending it, without the file name or original metadata. Large pictures are reduced to fit 4096 pixels per side, about 12 megapixels and 12 MiB. Keep the original file yourself if you need it.

The result and the original are shown side by side. A camera has different framing and lighting, so Shift skips pixel comparison on pictures supplied with requests. On the computer you can mark a spot before adding the task, or paste and drop batches of up to 100 pictures.
