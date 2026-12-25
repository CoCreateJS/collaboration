module.exports = {
    "organizationId": "",
    "key": "",
    "host": "",
    "sources": [
        {
            "array": "files",
            "object": {
                "name": "index.html",
                "path": "/docs/collaboration",
                "pathname": "/docs/collaboration/index.html",
                "src": "{{./docs/index.html}}",
                "host": [
                    "*"
                ],
                "directory": "collaboration",
                "content-type": "{{content-type}}",
                "public": "true"
            }
        }
    ]
};