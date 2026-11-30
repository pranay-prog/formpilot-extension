# FormPilot — Smart Google Forms Autofill Extension

Context-aware (College vs. Job/Internship) Chrome Extension that autofills Google Forms, skips unknown/custom questions with clear highlights, and automatically learns repeating questions when you click Next or Submit.

## Installation (1 Minute)

1. Unzip `formpilot-extension.zip`.
2. Open Chrome and navigate to `chrome://extensions`.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the unzipped `formpilot-extension` folder.
5. Pin **FormPilot** to your Chrome toolbar.

## Setup

1. Click the **FormPilot** extension icon.
2. Fill in your details under **Profiles**:
   - **Core**: Name, phone, LinkedIn, GitHub, CGPA, graduation year, etc.
   - **Job / Intern**: Personal email, resume link, preferred role, availability, expected stipend.
   - **College**: College email, college name, roll/register number, department, section.
3. Need a field that isn't listed (e.g. blood group, father's name)? Click **+ Add Custom Field** and name it after the question — `blood_group` fills "Blood Group", `father_name` fills "Father's Name".

## Any Website (job portals, college sites, sign-ups)

FormPilot also fills normal web forms using the same profile and memory (`generic.js`; Google Forms keeps its own filler).

- **Automatic**: on page load, and when new fields appear (multi-step forms), it fills empty fields it recognises — but only if it recognises **at least 2** on the page, so lone newsletter or login boxes are left alone. Filled fields get a green outline and a FormPilot message with **Undo**.
- **On demand**: click **Fill Form** in the popup on any page to fill whatever it recognises, even a single field.
- **Never filled**: passwords, card numbers/CVV, OTP/verification codes, captchas, bank details and search boxes.
- **Resume/CV**: file inputs labelled resume/CV get your saved file directly (if the site accepts that file type).
- **Learning**: answers you type on other sites are remembered when you click Submit/Apply/Next, but they rank below your profile and never overwrite answers learned on Google Forms.
- **Turn off** under **Settings → Also auto-fill forms on other websites**, or list sites under **Never run on these websites**.
- Not supported: custom JavaScript dropdowns that aren't real `<select>` elements.

## Resume / CV Auto-Upload

1. Open FormPilot → **Files** tab → **Choose file** for Resume and/or CV (max 10 MB each).
2. On a Google Form with a file-upload question mentioning "resume", "CV" or "biodata", FormPilot clicks **Add file**, waits for Google's upload dialog and drops your saved file into it. If the form asks for a CV and you only saved a resume (or the other way round), it uses the one you have.
3. You must be signed in to Google (Forms requires this for file questions). If the automatic upload can't finish, the dialog stays open so you can pick the file yourself, and the question is highlighted amber.

Turn it off under **Settings → Auto-upload saved resume / CV**. Saved files are not included in the JSON backup.

## Privacy — 100% Local

FormPilot makes no network requests. Your profile, learned answers and saved files live only in this browser's extension storage (`chrome.storage.local`). The extension can only access Google Forms pages and Google's upload dialog — it has no permission to talk to any other server. (A file you upload to a form is sent by Google Forms itself to the form owner, exactly as if you had picked it by hand.) Use **Settings → Export Backup** to keep a copy.

## How It Works

- **Local Matching**: Matches question wording to your profile using a built-in synonym list ("Mobile No.", "WhatsApp number" → phone), whole-word matching, and checks that skip questions about other people ("Father's name", "Emergency contact").

- **Auto-Context Detection**: Reads the form title, description, and questions to decide whether it's a **College** or **Job/Internship** form (you can override anytime in the bottom-right floating bar).
- **Safe Highlighting**: Auto-filled questions get a green border; skipped questions get an amber border (`Needs your input`) so you never miss custom prompts.
- **Auto-Learning**: Whenever you fill in a skipped question and click **Next** or **Submit** (or click **Learn** on the floating bar), FormPilot saves that Q&A tagged with the active context—automatically skipping long essay answers (>180 chars) and company-specific prompts.
- **Multi-Page Forms**: Automatically detects when you advance to the next section and fills the new page.
