# 1. Check Build Status

**Detail:** Verify Round 35 build is successfully deployed and accessible via the staging environment URL: https://staging.example.com/round35

**Acceptance:** Deployment status shows green and the URL returns HTTP 200 OK

**Reviewed:** accepted

**Artifacts:**
- #!/bin/bash

## Output

```bash
#!/bin/bash

# Check the HTTP status code of the staging environment URL
curl -I https://staging.example.com/round35 | grep 'HTTP/1.1 200' > /dev/null

if [ $? -eq 0 ]; then
  echo "Deployment status is green. URL returns HTTP 200 OK."
else
  echo "Deployment status is not green. URL does not return HTTP 200 OK."
fi
```
