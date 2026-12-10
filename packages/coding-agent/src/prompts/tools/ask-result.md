{% if timedOut %}No answer before the timeout; submitted the form's current values:{% else %}User answers:{% endif %}
{{json}}
{% if notes %}
Option notes:
{% for note in notes %}
- {{ note.question }}: {{ note.option }} [{{ note.name }}={{ note.value | tojson }}] — {{ note.text }}
{% endfor %}
{% endif %}
