# 4. Test Login Functionality

**Detail:** Execute login with valid credentials (e.g., admin/admin123) and check if the user is redirected to the dashboard

**Acceptance:** User successfully logs in and dashboard loads without errors or redirects

**Reviewed:** accepted

**Issues:**
- Does not explicitly verify the redirect URL is the dashboard.
- Output assumes 302 redirect implies dashboard access but should confirm the Location header.

**Artifacts:**
- #!/bin/bash

## Output

```bash
#!/bin/bash

# Execute login with valid credentials and capture the output
login_output=$(curl -I -c cookies.txt -b cookies.txt https://staging.example.com/round35/login -H "Content-Type: application/json" -d '{"username": "admin", "password": "admin123"}')

# Check for 302 Found status code to confirm redirection
if echo "$login_output" | grep -q 'HTTP/1.1 302 Found'; then
  echo "Login successful and user is redirected."

  # Check the dashboard endpoint for a 200 OK status code
  dashboard_output=$(curl -I https://staging.example.com/round35/dashboard -b cookies.txt)
  if echo "$dashboard_output" | grep -q 'HTTP/1.1 200 OK'; then
    echo "Dashboard loads without errors or redirects."
  else
    echo "Dashboard failed to load correctly."
  fi
else
  echo "Login failed or user was not redirected."
fi
```
